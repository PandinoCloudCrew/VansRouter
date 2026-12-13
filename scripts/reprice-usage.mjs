// Manual maintenance only. See FORK-MAINTENANCE.md for the rate-file contract.
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { MODEL_PRICING, PROVIDER_PRICING } from '../open-sse/providers/pricing.js';
import { CODEX_REVIEW_SUFFIX } from '../open-sse/providers/models/helpers.js';
import { parseArgs } from 'node:util';
function check(ok, msg) {
  if (!ok) throw Error(msg);
}
const instant = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const money = n => Number.isFinite(n) && n >= 0;
const own = (obj, key) => obj && Object.hasOwn(obj, key);
const fields = ['input', 'output', 'cached', 'cache_creation', 'reasoning'];
function price(row, w) {
  const t = JSON.parse(row.tokens);
  // Only the canonical history format has unambiguous cache-inclusive input.
  const {
    prompt_tokens: i,
    completion_tokens: o,
    cached_tokens: c,
    cache_creation_input_tokens: b,
    reasoning_tokens: r = 0
  } = t;
  check([i, o, c, b, r].every(n => Number.isSafeInteger(n) && n >= 0) && i === row.promptTokens && o === row.completionTokens && c + b <= i && (!own(t, 'total_tokens') || t.total_tokens === i + o), 'invalid token breakdown');
  check(Object.keys(t).every(k => ['prompt_tokens', 'completion_tokens', 'cached_tokens', 'cache_creation_input_tokens', 'reasoning_tokens', 'total_tokens', 'estimated'].includes(k)), 'unsupported token shape');
  check(!r || !(/gemini|antigravity/i.test(`${w.provider} ${w.model}`) || w.provider === 'gc'), 'ambiguous Gemini reasoning');
  check(!r || w.reasoning !== 'unspecified','unverified reasoning convention');
  const visible = w.reasoning === 'included' ? o - r : o;
  check(visible >= 0, 'reasoning exceeds inclusive output');
  const p = w.rates;
  const cost = ((i - c - b) * p.input + c * p.cached + b * p.cache_creation + visible * p.output + r * p.reasoning) / 1e6;
  check(money(cost), 'invalid calculated cost');
  return cost;
}
async function main() {
  const {
    values: v
  } = parseArgs({
    options: {
      db: {
        type: 'string'
      },
      'zero-unpriced': { type: 'boolean' },
      timezone: { type: 'string' },
      rates: {
        type: 'string'
      },
      apply: {
        type: 'string'
      }
    }
  });
  check(v.db && !(v.rates && v.timezone), 'Usage: node scripts/reprice-usage.mjs --db PATH [--timezone ZONE | --rates FILE] [--apply REVIEW_HASH]');
  check(!(v.rates && v['zero-unpriced']), '--zero-unpriced requires whole-database mode');
  const path = realpathSync(v.db),
    spec = v.rates ? JSON.parse(readFileSync(v.rates, 'utf8')) : {timeZone:v.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, windows:[]};
  check(typeof spec.timeZone === 'string' && spec.timeZone && Array.isArray(spec.windows) && (!v.rates || spec.windows.length), 'Specify deployment timeZone and nonempty windows');
  const date = new Intl.DateTimeFormat('sv-SE', {
    timeZone: spec.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  for (const [i, w] of spec.windows.entries()) {
    check([w.provider, w.model].every(x => typeof x === 'string' && x.trim().length) && instant(w.from) && instant(w.until) && w.from < w.until, 'Invalid provider/model or UTC window (use ISO timestamps with milliseconds)');
    check(['included', 'additional'].includes(w.reasoning) && fields.every(k => money(w.rates?.[k])) && Object.keys(w.rates).length === fields.length, 'Specify reasoning convention and five nonnegative rates');
    check(!spec.windows.slice(0, i).some(p => p.provider === w.provider && p.model === w.model && p.from < w.until && w.from < p.until), 'Overlapping rate windows');
  }
  const applying = v.apply !== undefined;
  if (applying) check(/^[0-9a-f]{64}$/.test(v.apply), 'Invalid preview hash');
  const db = new DatabaseSync(path, {
    readOnly: !applying
  });
  try {
    db.exec(applying ? 'BEGIN IMMEDIATE' : 'BEGIN');
    if (!v.rates) {
      for (const {provider,model} of db.prepare('SELECT DISTINCT provider,model FROM usageHistory ORDER BY provider,model').iterate()) {
        const codex = ['codex','cx'].includes(provider);
        const base = codex && model?.endsWith(CODEX_REVIEW_SUFFIX) ? model.slice(0,-CODEX_REVIEW_SUFFIX.length) : model;
        const catalog = own(PROVIDER_PRICING,provider) ? PROVIDER_PRICING[provider] : {};
        const rates = [model,base].flatMap(id=>[own(catalog,id) && catalog[id],own(MODEL_PRICING,id) && MODEL_PRICING[id]]).find(Boolean);
        const zeroFallback = !rates && v['zero-unpriced'] === true;
        spec.windows.push({provider,model,rateModel:base,zeroFallback,rates:rates ?? (zeroFallback ? Object.fromEntries(fields.map(k => [k,0])) : null),reasoning:codex || provider==='openai' ? 'included':'unspecified'});
      }
    }
    const rows = db.prepare('SELECT id,timestamp,provider,model,apiKey,connectionId,endpoint,promptTokens,completionTokens,tokens,cost FROM usageHistory WHERE provider IS ? AND model IS ?' + (v.rates ? ' AND julianday(timestamp)>=julianday(?) AND julianday(timestamp)<julianday(?)' : '') + ' ORDER BY id');
    const days = new Map(),
      changes = [],
      windows = [];
    const hash = createHash('sha256');
    const feed = x => hash.update(JSON.stringify(x) + '\n');
    feed(spec);
    for (const w of spec.windows) {
      const override = db.prepare("SELECT value FROM kv WHERE scope='pricing' AND key=?").get(w.provider);
      const custom = override && [w.model,w.rateModel].some(id => own(JSON.parse(override.value), id));
      if(v.rates) check(!db.prepare('SELECT 1 FROM usageHistory WHERE provider=? AND model=? AND julianday(timestamp) IS NULL LIMIT 1').get(w.provider, w.model), 'Invalid stored timestamp; cannot establish scope');
      const s = {
        ...w,
        matched: 0,
        changed: 0,
        unchanged: 0,
        blocked: 0,
        oldTotal: 0,
        newTotal: 0,
        reasons: {}
      };
      windows.push(s);
      let endpointCounts;
      for (const row of rows.iterate(w.provider, w.model, ...(v.rates ? [w.from,w.until] : []))) {
        feed(row);
        s.matched++;
        try {
          check(!custom,'saved pricing override');
          check(w.rates && fields.every(k=>money(w.rates[k])),'missing exact catalog rate');
          check(money(row.cost), 'invalid stored cost');
          const next = price(row, w);
          const delta = next - row.cost;
          {
            const key = date.format(new Date(row.timestamp));
            if (!days.has(key)) {
              const raw = db.prepare('SELECT data FROM usageDaily WHERE dateKey=?').get(key);
              check(raw, 'missing daily aggregate');
              feed([key, raw.data]);
              days.set(key, JSON.parse(raw.data));
            }
            const day = days.get(key);
            const suffix = `${row.model}|${row.provider}`;
            const keys = [['byProvider', row.provider], ['byModel', suffix], ['byApiKey', `${row.apiKey || 'local-no-key'}|${suffix}`], ['byEndpoint', `${row.endpoint || 'Unknown'}|${suffix}`]];
            if (row.connectionId) keys.push(['byAccount', row.connectionId]);
            const targets = [day, ...keys.map(([group, k]) => own(day[group], k) ? day[group][k] : null)];
            check(targets.every(x => x && money(x.cost) && Number.isFinite(x.cost + delta) && x.cost + delta >= -1e-8), 'missing or inconsistent daily breakdown');
            if (own(day.byEndpoint, `Unknown|${suffix}`)) {
              // A deduplicated history row can acquire an endpoint after aggregation.
              // If attribution no longer reconciles, do not move money between endpoints.
              if (!endpointCounts) {
                endpointCounts = new Map();
                for (const h of db.prepare('SELECT timestamp,endpoint FROM usageHistory WHERE provider=? AND model=?').iterate(w.provider, w.model)) {
                  const k = JSON.stringify([date.format(new Date(h.timestamp)), h.endpoint || 'Unknown']);
                  endpointCounts.set(k, (endpointCounts.get(k) || 0) + 1);
                }
              }
              for (const ep of new Set(['Unknown', row.endpoint || 'Unknown'])) check(day.byEndpoint[`${ep}|${suffix}`]?.requests === (endpointCounts.get(JSON.stringify([key, ep])) || 0), 'ambiguous endpoint attribution');
            }
            if (delta !== 0) {
              for (const target of targets) target.cost = Math.max(0, target.cost + delta);
              changes.push([next, row.id]);
              s.changed++;
            } else s.unchanged++;
          }
          s.oldTotal += row.cost;
          s.newTotal += next;
        } catch (e) {
          s.blocked++;
          const reason = ['unverified reasoning convention','missing exact catalog rate','saved pricing override','ambiguous endpoint attribution', 'ambiguous Gemini reasoning', 'invalid token breakdown', 'unsupported token shape', 'invalid stored cost', 'invalid calculated cost', 'reasoning exceeds inclusive output', 'missing daily aggregate', 'missing or inconsistent daily breakdown'].includes(e.message) ? e.message : 'invalid stored data';
          s.reasons[reason] = (s.reasons[reason] || 0) + 1;
        }
      }
    }
    const report = {
      windows,
      review: hash.digest('hex'),
      applied: false
    };
    if (windows.some(w => w.blocked)) {
      console.log(JSON.stringify(report, null, 2));
      throw Error('Blocked rows; no changes applied. Totals exclude blocked rows.');
    }
    if (applying) {
      check(v.apply === report.review, 'Inputs changed; preview again');
      if (changes.length) {
        const destination = join(mkdtempSync(join(dirname(path), 'reprice-backup-')), 'data.sqlite');
        const reader = new DatabaseSync(path, {
          readOnly: true
        });
        try {
          await backup(reader, destination);
        } finally {
          reader.close();
        }
        const copy = new DatabaseSync(destination, {
          readOnly: true
        });
        try {
          check(copy.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Backup integrity check failed');
        } finally {
          copy.close();
        }
        report.backup = destination;
        const update = db.prepare('UPDATE usageHistory SET cost=? WHERE id=?');
        for (const args of changes) check(update.run(...args).changes === 1, 'Lost history row');
        const daily = db.prepare('UPDATE usageDaily SET data=? WHERE dateKey=?');
        for (const [key, day] of days) check(daily.run(JSON.stringify(day), key).changes === 1, 'Lost daily aggregate');
        const historyCheck = db.prepare('SELECT cost FROM usageHistory WHERE id=?');
        for (const [cost, id] of changes) check(historyCheck.get(id)?.cost === cost, 'History reconciliation failed');
        const dailyCheck = db.prepare('SELECT data FROM usageDaily WHERE dateKey=?');
        for (const [key, day] of days) check(dailyCheck.get(key)?.data === JSON.stringify(day), 'Daily reconciliation failed');
      }
      report.applied = true;
    }
    db.exec('COMMIT');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    db.close();
  } // SQLite rolls back an uncommitted transaction on close.
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
