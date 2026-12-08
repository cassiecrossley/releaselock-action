/**
 * releaselock-action
 * Node 20 JavaScript action with no npm install step.
 * Parses workflow YAML for uses: refs, follows local actions, and posts
 * the refs to POST /v1/scan/workflows.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const yaml = require('./vendor/yaml.js');

const DEFAULT_API_BASE = 'https://releaselock.dev';
const DEFAULT_GLOB = '.github/workflows/*.yml,.github/workflows/*.yaml';
const FAIL_ON_ALIASES = {
  unlocked: 'unlocked',
  'checksums-only': 'checksums-only',
  'checksum-only': 'checksums-only',
  signed: 'signed',
  attested: 'attested',
  immutable: 'immutable',
  none: 'none',
  off: 'none',
};

function getInput(env, name, fallback = '') {
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const value = env[key];
  return value === undefined || value === '' ? fallback : value;
}

const BOOLEAN_TRUE = new Set(['true', '1', 'yes']);
const BOOLEAN_FALSE = new Set(['false', '0', 'no']);

function getBooleanInput(env, name, fallback = false) {
  const original = String(getInput(env, name, fallback ? 'true' : 'false')).trim();
  const value = original.toLowerCase();
  if (BOOLEAN_TRUE.has(value)) return true;
  if (BOOLEAN_FALSE.has(value)) return false;
  const shown = original.length > 40 ? `${original.slice(0, 40)}...` : original;
  throw new Error(`Invalid value for ${name}: "${shown}". Expected true, false, yes, no, 1, or 0.`);
}

function normalizeFailOn(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (!raw) return 'unlocked';
  const hyphenated = raw.replace(/[\s_]+/g, '-');
  return FAIL_ON_ALIASES[hyphenated] || hyphenated;
}

function normalizeOnFailure(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (!raw || raw === 'fail' || raw === 'error') return 'fail';
  if (raw === 'warn' || raw === 'warning') return 'warn';
  return 'fail';
}

function normalizeAllowList(value) {
  return String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .join(', ');
}

function splitGlobList(raw) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (const ch of String(raw || '')) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      const piece = cur.trim();
      if (piece) out.push(piece);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const last = cur.trim();
  if (last) out.push(last);
  return out;
}

function globToRegExp(pattern) {
  let source = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  source = source.replace(/\./g, '\\.').replace(/\*\*/g, '::DS::').replace(/\*/g, '[^/]*').replace(/::DS::/g, '.*');
  source = source.replace(/\{([^}]+)\}/g, (_, alts) => `(?:${alts.split(',').join('|')})`);
  return new RegExp(`^${source}$`, 'i');
}

function walkMatch(root, patterns) {
  const files = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  walk(root);
  const matchers = patterns.map(globToRegExp);
  return files
    .map((full) => ({
      full,
      rel: path.relative(root, full).split(path.sep).join('/'),
    }))
    .filter((file) => matchers.some((re) => re.test(file.rel)));
}

const MAX_YAML_DEPTH = 100;
const MAX_LOCAL_FILES = 200;

function lineOf(node, lineCounter) {
  if (!node || !Array.isArray(node.range) || !lineCounter) return undefined;
  const pos = lineCounter.linePos(node.range[0]);
  if (!pos || !Number.isFinite(pos.line) || pos.line < 1) return undefined;
  return pos.line;
}

function shortError(err) {
  const message = err && err.message ? String(err.message) : String(err);
  const line = message.split(/\r?\n/, 1)[0].trim();
  if (!line) return 'Invalid YAML';
  if (line.length <= 300) return line;
  return `${line.slice(0, 300)}...`;
}

function resolveAlias(node, doc) {
  let resolved;
  try {
    resolved = node.resolve(doc);
  } catch (err) {
    throw new Error(err && err.message ? err.message : 'Could not resolve a YAML alias');
  }
  if (!resolved) throw new Error(`Unresolved YAML alias *${node.source}`);
  return resolved;
}

function keyName(node, doc, guard) {
  if (!node) return '';
  const seen = guard || new Set();
  if (seen.has(node)) return '';
  seen.add(node);
  if (yaml.isAlias(node)) return keyName(resolveAlias(node, doc), doc, seen);
  if (!yaml.isScalar(node) || typeof node.value !== 'string') return '';
  return node.value;
}

function usesRef(node, doc, guard) {
  if (!node) return '';
  const seen = guard || new Set();
  if (seen.has(node)) return '';
  seen.add(node);
  if (yaml.isAlias(node)) return usesRef(resolveAlias(node, doc), doc, seen);
  if (!yaml.isScalar(node) || typeof node.value !== 'string') return '';
  return node.value.trim();
}

function walkYaml(node, doc, lineCounter, refs, seen, depth) {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  if (depth > MAX_YAML_DEPTH) throw new Error('YAML is nested too deeply to scan safely.');
  seen.add(node);
  if (yaml.isAlias(node)) {
    walkYaml(resolveAlias(node, doc), doc, lineCounter, refs, seen, depth + 1);
    return;
  }
  if (yaml.isMap(node)) {
    for (const pair of node.items) {
      if (!pair) continue;
      if (keyName(pair.key, doc) === 'uses') {
        const ref = usesRef(pair.value, doc);
        if (ref) {
          refs.push({
            ref,
            line: lineOf(pair.value, lineCounter) || lineOf(pair.key, lineCounter),
          });
        }
      }
      walkYaml(pair.key, doc, lineCounter, refs, seen, depth + 1);
      walkYaml(pair.value, doc, lineCounter, refs, seen, depth + 1);
    }
    return;
  }
  if (yaml.isSeq(node)) {
    for (const item of node.items) {
      walkYaml(item, doc, lineCounter, refs, seen, depth + 1);
    }
  }
}

function extractUsesRefs(yamlText) {
  const text = String(yamlText || '');
  const lineCounter = new yaml.LineCounter();
  let docs;
  try {
    docs = yaml.parseAllDocuments(text, {
      lineCounter,
      logLevel: 'silent',
      uniqueKeys: false,
      strict: false,
      maxAliasCount: 100,
    });
  } catch (err) {
    throw new Error(shortError(err));
  }
  for (const doc of docs) {
    for (const err of doc.errors || []) {
      // A compact mapping such as `run: echo "k: v"` is rejected by a strict
      // reading of YAML, but GitHub Actions runs it. The rest of the document
      // is still parsed, and any real `uses` key inside it is still walked.
      if (err.code === 'BLOCK_AS_IMPLICIT_KEY') continue;
      throw new Error(shortError(err));
    }
  }
  const refs = [];
  for (const doc of docs) {
    walkYaml(doc.contents, doc, lineCounter, refs, new Set(), 0);
  }
  return refs;
}

function isLocalRef(ref) {
  return typeof ref === 'string' && ref.startsWith('./') && !ref.includes('\0');
}

function isInsideRoot(rootReal, candidate) {
  const rel = path.relative(rootReal, candidate);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

function resolveLocalManifest(workspace, ref) {
  let rootReal;
  try {
    rootReal = fs.realpathSync(path.resolve(workspace));
  } catch (err) {
    return { error: `Could not resolve workspace: ${err.message}` };
  }
  const raw = ref.slice(2).replace(/\/+$/, '');
  const lexical = path.resolve(rootReal, raw);
  if (!isInsideRoot(rootReal, lexical)) {
    return { error: `Local ref "${ref}" resolves outside the workspace.` };
  }
  try {
    fs.lstatSync(lexical);
  } catch {
    return { missing: true };
  }
  let real;
  try {
    real = fs.realpathSync(lexical);
  } catch (err) {
    return { error: `Could not resolve local ref "${ref}": ${err.message}` };
  }
  if (!isInsideRoot(rootReal, real)) {
    return { error: `Local ref "${ref}" points outside the workspace.` };
  }
  let realStat;
  try {
    realStat = fs.statSync(real);
  } catch (err) {
    return { error: `Could not stat local ref "${ref}": ${err.message}` };
  }
  let manifest = null;
  if (realStat.isDirectory()) {
    for (const name of ['action.yml', 'action.yaml']) {
      const candidate = path.join(real, name);
      if (!fs.existsSync(candidate)) continue;
      let fileReal;
      try {
        fileReal = fs.realpathSync(candidate);
      } catch (err) {
        return { error: `Could not resolve ${name} for "${ref}": ${err.message}` };
      }
      if (!isInsideRoot(rootReal, fileReal)) {
        return { error: `Local ref "${ref}" points outside the workspace.` };
      }
      manifest = fileReal;
      break;
    }
    if (!manifest) return { missing: true };
  } else if (realStat.isFile()) {
    const base = path.basename(real);
    const yamlFile = base === 'action.yml' || base === 'action.yaml' || base.endsWith('.yml') || base.endsWith('.yaml');
    if (!yamlFile) return { missing: true };
    manifest = real;
  } else {
    return { missing: true };
  }
  const rel = path.relative(rootReal, manifest).split(path.sep).join('/');
  return { full: manifest, rel };
}

function expandLocalRefs(workspace, found, visited) {
  let opened = 0;
  for (let i = 0; i < found.length; i += 1) {
    const item = found[i];
    if (!isLocalRef(item.ref)) continue;
    const resolved = resolveLocalManifest(workspace, item.ref);
    if (resolved.error) return resolved;
    if (!resolved.full || visited.has(resolved.full)) continue;
    if (opened >= MAX_LOCAL_FILES) {
      return { error: `Too many local action files to scan (limit ${MAX_LOCAL_FILES}).` };
    }
    opened += 1;
    visited.add(resolved.full);
    let text;
    try {
      text = fs.readFileSync(resolved.full, 'utf8');
    } catch (err) {
      return { error: `Could not read ${resolved.rel}: ${err.message}` };
    }
    let refs;
    try {
      refs = extractUsesRefs(text);
    } catch (err) {
      return { error: `Could not parse ${resolved.rel}: ${shortError(err)}` };
    }
    for (const ref of refs) {
      found.push({ ref: ref.ref, file: resolved.rel, line: ref.line });
    }
  }
  return { added: opened };
}

function validateApiBase(apiBase) {
  let url;
  try {
    url = new URL(apiBase);
  } catch {
    return { error: 'Invalid api-base. Use an absolute https URL. http is only allowed for localhost, 127.0.0.1, or ::1.' };
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const https = url.protocol === 'https:';
  const httpLocal = url.protocol === 'http:' && local;
  if (!https && !httpLocal) {
    return { error: 'api-base must use https unless the host is localhost, 127.0.0.1, or ::1.' };
  }
  const endpoint = `${apiBase}/v1/scan/workflows`;
  let endpointUrl;
  try {
    endpointUrl = new URL(endpoint);
  } catch {
    return { error: 'Invalid api-base. Use an absolute https URL. http is only allowed for localhost, 127.0.0.1, or ::1.' };
  }
  return { endpoint, origin: endpointUrl.origin };
}

function redactSecrets(message, endpoint) {
  let text = String(message == null ? '' : message);
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return text;
  }
  if (url.href) text = text.split(url.href).join(url.origin);
  if (endpoint) text = text.split(endpoint).join(url.origin);
  if (url.username || url.password) {
    text = text.split(`${url.username}:${url.password}@`).join('');
    text = text.split(`${encodeURIComponent(url.username)}:${encodeURIComponent(url.password)}@`).join('');
    if (url.password) text = text.split(url.password).join('');
    if (url.username) text = text.split(url.username).join('');
  }
  return text;
}

function extractDockerfileFindings(text, relPath) {
  const findings = [];
  const body = String(text || '');
  if (/curl\b[^\n|]*\|\s*(?:sudo\s+)?(?:bash|sh)\b/i.test(body)) {
    findings.push({
      ref: 'curl-bash://dockerfile-install',
      file: relPath,
      detail: 'curl piped to a shell',
    });
  }
  const urlRe = /(?:ADD|COPY)\s+(?:--[^\s]+\s+)*(https?:\/\/[^\s]+)/gi;
  let match;
  while ((match = urlRe.exec(body)) !== null) {
    findings.push({
      ref: `download://${match[1]}`,
      file: relPath,
      detail: 'remote ADD or COPY',
    });
  }
  return findings;
}

function workflowEscape(value) {
  return String(value == null ? '' : value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function annotate(write, level, message, file, line) {
  const loc = file ? ` file=${workflowEscape(file)}${line ? `,line=${line}` : ''}` : '';
  write(`::${level}${loc}::${workflowEscape(message)}`);
}

function escapeMd(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '&#96;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/\(/g, '&#40;')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function writeOutput(env, name, value) {
  const outPath = env.GITHUB_OUTPUT;
  if (!outPath) return;
  const text = String(value);
  if (text.includes('\n')) {
    const delim = `RL_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    fs.appendFileSync(outPath, `${name}<<${delim}\n${text}\n${delim}\n`);
  } else {
    fs.appendFileSync(outPath, `${name}=${text}\n`);
  }
}

function appendSummary(env, markdown, write) {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    write(`\n--- Step summary ---\n${markdown}`);
    return;
  }
  fs.appendFileSync(summaryPath, markdown);
}

function locationIndex(found) {
  const map = new Map();
  for (const item of found) {
    const key = item.ref;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

function recommendation(item) {
  if (item.recommended_sha && item.owner && item.repo && !item.sha_pinned) {
    const sub = item.subpath ? `/${item.subpath}` : '';
    return `Pin to ${item.owner}/${item.repo}${sub}@${item.recommended_sha}`;
  }
  return item.recommended_action || item.error || '';
}

function buildSummary({ failOn, requireSha, onFailure, rows, findings, policyFailed, count, failingCount }) {
  let md = '## ReleaseLock gate\n\n';
  md += 'Checked workflow `uses:` refs with the [ReleaseLock](https://releaselock.dev) API (`POST /v1/scan/workflows`).\n\n';
  if (!rows.length && !findings.length) {
    md += 'No `uses:` refs or Dockerfile download patterns were found.\n\n';
  }
  if (rows.length) {
    md += '| Dependency | Ref | Status | Policy | Recommendation |\n';
    md += '|---|---|---|---|---|\n';
    for (const item of rows) {
      const dep = item.owner && item.repo ? `${item.owner}/${item.repo}` : item.ref || '';
      const status = item.integrity_status || 'Unknown';
      const policy = item.fails_policy ? 'fail' : 'pass';
      const where = (item.locations || [])
        .map((loc) => (loc.line ? `${loc.file}:${loc.line}` : loc.file))
        .filter(Boolean)
        .join(', ');
      const depCell = where ? `${dep} (${where})` : dep;
      md += `| ${escapeMd(depCell)} | ${escapeMd(item.current_ref || item.ref || '')} | ${escapeMd(status)} | ${policy} | ${escapeMd(recommendation(item))} |\n`;
    }
    md += '\n';
  }
  if (findings.length) {
    md += 'Dockerfile review (warning only, these do not change the API policy result):\n\n';
    md += '| File | Pattern | Detail |\n|---|---|---|\n';
    for (const finding of findings) {
      md += `| ${escapeMd(finding.file)} | ${escapeMd(finding.ref)} | ${escapeMd(finding.detail)} |\n`;
    }
    md += '\n';
  }
  md += `Policy: fail-on \`${escapeMd(failOn)}\`, require-sha-pinning \`${requireSha}\`, on-failure \`${escapeMd(onFailure)}\`.\n\n`;
  md += `Result: **${policyFailed ? 'failed' : 'passed'}**. Failing ${failingCount} of ${count}.\n`;
  return md;
}

/**
 * Anonymous usage signal. Sends a one-way SHA-256 of the repository name so
 * ReleaseLock can count distinct repos per day. The repo name itself is never sent.
 * Turn off with `anonymous-usage: false`.
 */
function usageHeaders(env, enabled) {
  if (!enabled) return {};
  const repo = String(env.GITHUB_REPOSITORY || '').trim().toLowerCase();
  if (!repo) return {};
  const hash = crypto.createHash('sha256').update(`releaselock-gate-v1:${repo}`).digest('hex');
  return { 'x-releaselock-repo-hash': hash };
}

async function runReleaseLock(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const write = options.write || ((line) => console.log(line));
  const writeErr = options.writeErr || ((line) => console.error(line));
  const workspace = options.workspace || env.GITHUB_WORKSPACE || process.cwd();

  const outputs = {};
  const failClosed = (message) => {
    annotate(writeErr, 'error', message);
    const summary = `## ReleaseLock gate\n\n${escapeMd(message)}\n\nThe job fails closed when the scan cannot be completed.\n`;
    const payload = { ok: false, error: message, policy_failed: true };
    outputs['policy-failed'] = 'true';
    outputs['result-json'] = JSON.stringify(payload);
    appendSummary(env, summary, write);
    for (const [name, value] of Object.entries(outputs)) writeOutput(env, name, value);
    return { exitCode: 1, outputs, summary };
  };

  let requireSha;
  let scanDocker;
  let anonymousUsage;
  try {
    requireSha = getBooleanInput(env, 'require-sha-pinning', true);
    scanDocker = getBooleanInput(env, 'scan-dockerfiles', true);
    anonymousUsage = getBooleanInput(env, 'anonymous-usage', true);
  } catch (err) {
    return failClosed(err && err.message ? err.message : String(err));
  }

  const failOn = normalizeFailOn(getInput(env, 'fail-on', 'unlocked'));
  const allowList = normalizeAllowList(getInput(env, 'allow-list', ''));
  const apiBase = getInput(env, 'api-base', DEFAULT_API_BASE).trim().replace(/\/+$/, '');
  const apiBaseCheck = validateApiBase(apiBase);
  if (apiBaseCheck.error) return failClosed(apiBaseCheck.error);
  const onFailureInput = String(getInput(env, 'on-failure', 'fail')).trim().toLowerCase();
  const onFailure = normalizeOnFailure(onFailureInput);
  const workflowGlob = getInput(env, 'workflow-glob', DEFAULT_GLOB);
  const knownOnFailure = new Set(['', 'fail', 'error', 'warn', 'warning']);

  if (!knownOnFailure.has(onFailureInput)) {
    annotate(write, 'warning', `Unknown on-failure value "${onFailureInput}". Using fail.`);
  }

  const patterns = splitGlobList(workflowGlob);
  const workflowFiles = walkMatch(workspace, patterns.length ? patterns : splitGlobList(DEFAULT_GLOB));
  write(`ReleaseLock: scanning ${workflowFiles.length} workflow file(s)`);

  const found = [];
  const visited = new Set();
  for (const file of workflowFiles) {
    let text;
    try {
      text = fs.readFileSync(file.full, 'utf8');
    } catch (err) {
      annotate(write, 'warning', `Could not read ${file.rel}: ${err.message}`);
      continue;
    }
    let refs;
    try {
      refs = extractUsesRefs(text);
    } catch (err) {
      return failClosed(`Could not parse ${file.rel}: ${shortError(err)}`);
    }
    try {
      visited.add(fs.realpathSync(file.full));
    } catch {
      visited.add(path.resolve(file.full));
    }
    for (const ref of refs) {
      found.push({ ref: ref.ref, file: file.rel, line: ref.line });
    }
  }

  const expanded = expandLocalRefs(workspace, found, visited);
  if (expanded.error) return failClosed(expanded.error);
  if (expanded.added) write(`ReleaseLock: read ${expanded.added} local action file(s)`);

  const findings = [];
  if (scanDocker) {
    const dockerFiles = walkMatch(workspace, ['Dockerfile', '**/Dockerfile', 'Dockerfile.*', '**/Dockerfile.*']);
    for (const file of dockerFiles) {
      let text = '';
      try {
        text = fs.readFileSync(file.full, 'utf8');
      } catch {
        continue;
      }
      findings.push(...extractDockerfileFindings(text, file.rel));
    }
  }

  const finish = (exitCode, summary, resultJson) => {
    outputs['policy-failed'] = exitCode === 0 && resultJson && resultJson.policy_failed === false ? 'false' : outputs['policy-failed'];
    appendSummary(env, summary, write);
    for (const [name, value] of Object.entries(outputs)) writeOutput(env, name, value);
    return { exitCode, outputs, summary };
  };

  if (!found.length && !findings.length) {
    const summary = buildSummary({
      failOn,
      requireSha,
      onFailure,
      rows: [],
      findings: [],
      policyFailed: false,
      count: 0,
      failingCount: 0,
    });
    const payload = { ok: true, count: 0, results: [], policy_failed: false, failing_count: 0 };
    outputs['policy-failed'] = 'false';
    outputs['result-json'] = JSON.stringify(payload);
    write('ReleaseLock: no uses refs found.');
    return finish(0, summary, payload);
  }

  const uniqueRefs = [];
  const seen = new Set();
  for (const item of found) {
    if (seen.has(item.ref)) continue;
    seen.add(item.ref);
    uniqueRefs.push(item.ref);
  }
  const byRef = locationIndex(found);

  let data;
  if (!uniqueRefs.length) {
    data = { ok: true, count: 0, results: [], policy_failed: false, failing_count: 0, fail_on: failOn, require_sha_pinning: requireSha };
  } else {
    const payload = {
      actions: uniqueRefs,
      fail_on: failOn,
      require_sha_pinning: requireSha,
      allow_list: allowList,
    };
    const endpoint = apiBaseCheck.endpoint;
    write(`ReleaseLock: POST ${apiBaseCheck.origin} (${uniqueRefs.length} ref(s))`);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'releaselock-action',
          ...usageHeaders(env, anonymousUsage),
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`Non-JSON response (${res.status}): ${text.slice(0, 200)}`);
      }
      if (!data || typeof data !== 'object' || !res.ok || data.ok === false) {
        const detail = data && typeof data === 'object' ? data.error : '';
        throw new Error(detail || `HTTP ${res.status}`);
      }
    } catch (err) {
      const message = redactSecrets(err && err.message ? err.message : String(err), endpoint);
      annotate(writeErr, 'error', `ReleaseLock API error: ${message}`);
      const summary = `## ReleaseLock gate\n\nThe scan API request failed: ${escapeMd(message)}\n\nThe job fails closed when the API cannot be evaluated.\n`;
      const payload = { ok: false, error: message, policy_failed: true };
      outputs['policy-failed'] = 'true';
      outputs['result-json'] = JSON.stringify(payload);
      appendSummary(env, summary, write);
      for (const [name, value] of Object.entries(outputs)) writeOutput(env, name, value);
      return { exitCode: 1, outputs, summary };
    }
  }

  const results = Array.isArray(data.results) ? data.results : [];
  for (const item of results) {
    item.locations = byRef.get(item.ref) || [];
  }
  const policyFailed = typeof data.policy_failed === 'boolean'
    ? data.policy_failed
    : results.some((item) => item.fails_policy);
  const failingCount = Number.isFinite(data.failing_count)
    ? data.failing_count
    : results.filter((item) => item.fails_policy).length;
  const count = Number.isFinite(data.count) ? data.count : results.length;

  if (data.d1_unavailable) {
    annotate(write, 'warning', 'ReleaseLock reported d1_unavailable. Treat integrity results as incomplete.');
  }

  for (const item of results) {
    const where = (item.locations && item.locations[0]) || {};
    if (item.fails_policy) {
      const reasons = Array.isArray(item.fail_reasons) && item.fail_reasons.length
        ? item.fail_reasons.join(', ')
        : item.integrity_status || 'policy';
      const message = `${item.ref} failed ReleaseLock policy (${reasons}). ${recommendation(item)}`.trim();
      annotate(onFailure === 'warn' ? write : writeErr, onFailure === 'warn' ? 'warning' : 'error', message, where.file, where.line);
    } else if (item.drift_detected) {
      annotate(write, 'warning', `${item.ref} has release drift in the ReleaseLock directory.`, where.file, where.line);
    } else if (item.kind === 'docker' && !String(item.ref || '').includes('@sha256:')) {
      annotate(write, 'warning', `${item.ref} is a docker action without an image digest.`, where.file, where.line);
    }
  }
  for (const finding of findings) {
    annotate(write, 'warning', `${finding.file}: ${finding.detail} (${finding.ref}).`, finding.file);
  }

  const summary = buildSummary({
    failOn,
    requireSha,
    onFailure,
    rows: results,
    findings,
    policyFailed,
    count,
    failingCount,
  });
  outputs['policy-failed'] = policyFailed ? 'true' : 'false';
  outputs['result-json'] = JSON.stringify(data);

  let exitCode = 0;
  if (policyFailed && onFailure === 'fail') {
    annotate(writeErr, 'error', `ReleaseLock policy failed for ${failingCount} dependenc${failingCount === 1 ? 'y' : 'ies'}. See the job summary.`);
    exitCode = 1;
  } else if (policyFailed) {
    annotate(write, 'warning', `ReleaseLock policy matched ${failingCount} dependenc${failingCount === 1 ? 'y' : 'ies'}. on-failure=warn, so the job stays green.`);
    write('ReleaseLock: policy matched, reported as warnings.');
  } else {
    write('ReleaseLock: policy passed.');
  }

  appendSummary(env, summary, write);
  for (const [name, value] of Object.entries(outputs)) writeOutput(env, name, value);
  return { exitCode, outputs, summary };
}

async function main() {
  try {
    const result = await runReleaseLock();
    process.exitCode = result.exitCode;
  } catch (err) {
    const message = err && err.stack ? err.stack : String(err);
    console.error(`::error::${workflowEscape(message)}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  runReleaseLock,
  usageHeaders,
  extractUsesRefs,
  extractDockerfileFindings,
  splitGlobList,
  globToRegExp,
  normalizeFailOn,
  normalizeOnFailure,
  normalizeAllowList,
  walkMatch,
};
