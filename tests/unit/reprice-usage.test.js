import { it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
function fixture(ctx) {
  const dir = mkdtempSync(join(tmpdir(), 'reprice-'));
  ctx.onTestFinished(() => rmSync(dir, {
    recursive: true,
    force: true
  }));
  const path = join(dir, 'data.sqlite'),
    file = join(dir, 'rates.json');
  const db = new DatabaseSync(path);
  ctx.onTestFinished(() => db.close());
  db.exec(`CREATE TABLE usageHistory(id INTEGER PRIMARY KEY,timestamp TEXT,model TEXT,provider TEXT,connectionId TEXT,apiKey TEXT,endpoint TEXT,promptTokens INTEGER,completionTokens INTEGER,tokens TEXT,cost REAL); CREATE TABLE usageDaily(dateKey TEXT PRIMARY KEY,data TEXT); CREATE TABLE kv(scope TEXT,key TEXT,value TEXT);`);
  const row = db.prepare('INSERT INTO usageHistory VALUES(NULL,?,?,?,?,?,?,?,?,?,?)');
  for (const [i, cost] of [0, 10, 1, 3, 7].entries()) row.run(`2026-01-0${i === 4 ? 2 : 1}T00:00:00.000Z`, 'm', 'codex', 'a', 'secret-test', '/v1', 1000000, 100000, JSON.stringify({
    prompt_tokens: 1000000,
    completion_tokens: 100000,
    cached_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_tokens: 50000
  }), cost);
  const day = {
    cost: 14,
    requests: 4
  };
  for (const [group, key] of Object.entries({
    byAccount: 'a',
    byApiKey: 'secret-test|m|codex',
    byProvider: 'codex',
    byEndpoint: '/v1|m|codex',
    byModel: 'm|codex'
  })) day[group] = {
    [key]: {
      cost: 14,
      requests: 4
    }
  };
  db.prepare('INSERT INTO usageDaily VALUES(?,?)').run('2026-01-01', JSON.stringify(day));
  const window = {
    provider: 'codex',
    model: 'm',
    from: '2026-01-01T00:00:00.000Z',
    until: '2026-01-02T00:00:00.000Z',
    reasoning: 'included',
    rates: {
      input: 2,
      output: 10,
      cached: 0,
      reasoning: 10,
      cache_creation: 2.5
    }
  };
  const save = (windows = [window]) => writeFileSync(file, JSON.stringify({
    timeZone: 'UTC',
    windows
  }));
  save();
  const run = (...args) => spawnSync(process.execPath, ['scripts/reprice-usage.mjs', '--db', path, '--rates', file, ...args], {
    encoding: 'utf8'
  });
  return {
    db,
    dir,
    run,
    window,
    save
  };
}
it('reprices all matching costs exactly once, backs up original DB, and changes only cost fields', ctx => {
  const {
    db,
    dir,
    run
  } = fixture(ctx);
  const preview = run();
  expect(preview.status, preview.stderr).toBe(0);
  expect(preview.stdout).not.toContain('secret-test');
  const p = JSON.parse(preview.stdout);
  expect(p.windows[0]).toMatchObject({
    matched: 4,
    changed: 3,
    unchanged: 1,
    blocked: 0,
    oldTotal: 14,
    newTotal: 12
  });
  expect(db.prepare('SELECT sum(cost) AS n FROM usageHistory').get().n).toBe(21);
  const a = run('--apply', p.review);
  expect(a.status, a.stderr).toBe(0);
  const b = new DatabaseSync(JSON.parse(a.stdout).backup, {
    readOnly: true
  });
  expect(b.prepare('SELECT sum(cost) AS n FROM usageHistory').get().n).toBe(21);
  b.close();
  expect(db.prepare('SELECT cost FROM usageHistory ORDER BY id').all().map(x => x.cost)).toEqual([3, 3, 3, 3, 7]);
  const day = JSON.parse(db.prepare('SELECT data FROM usageDaily').get().data);
  expect(day.requests).toBe(4);
  for (const [k, v] of Object.entries(day)) if (k.startsWith('by')) expect(Object.values(v)[0]).toEqual({
    requests: 4,
    cost: 12
  });
  expect(day.cost).toBe(12);
  expect(JSON.parse(run().stdout).windows[0].changed).toBe(0);
  expect(readdirSync(dir).length).toBeGreaterThan(2);
});
it('rejects overlapping windows, malformed tokens, stale review and SQLite errors without partial writes', ctx => {
  const {
    db,
    run,
    save,
    window
  } = fixture(ctx);
  save([window, window]);
  expect(run().status).not.toBe(0);
  save();
  const {
    review
  } = JSON.parse(run().stdout);
  db.exec('UPDATE usageHistory SET cost=9 WHERE id=2');
  expect(run('--apply', review).status).not.toBe(0);
  db.exec("UPDATE usageHistory SET tokens='{}' WHERE id=1");
  const blocked = run();
  expect(JSON.parse(blocked.stdout).windows[0].blocked).toBe(1);
  expect(blocked.status).not.toBe(0);
  db.exec('UPDATE usageHistory SET tokens=(SELECT tokens FROM usageHistory WHERE id=2) WHERE id=1');
  const ready = JSON.parse(run().stdout);
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON usageDaily BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  expect(run('--apply', ready.review).status).not.toBe(0);
  expect(db.prepare('SELECT cost FROM usageHistory WHERE id=1').get().cost).toBe(0);
});
it('rolls back if a trigger silently alters the stored correction', ctx => {
  const {
    db,
    run
  } = fixture(ctx);
  const {
    review
  } = JSON.parse(run().stdout);
  db.exec('CREATE TRIGGER drift AFTER UPDATE ON usageHistory BEGIN UPDATE usageHistory SET cost=0 WHERE id=NEW.id; END');
  expect(run('--apply', review).status).not.toBe(0);
  expect(db.prepare('SELECT sum(cost) AS n FROM usageHistory').get().n).toBe(21);
});
it('refuses custom prices and missing buckets, reports only non-sensitive blocked reasons', ctx => {
  const {
    db,
    run
  } = fixture(ctx);
  db.exec(`INSERT INTO kv VALUES('pricing','codex','{"m":{"input":0}}')`);
  expect(run().status).not.toBe(0);
  db.exec("DELETE FROM kv; UPDATE usageDaily SET data=json_remove(data,'$.byApiKey')");
  const res = run();
  expect(res.status).not.toBe(0);
  expect(JSON.parse(res.stdout).windows[0]).toMatchObject({
    matched: 4,
    unchanged: 0,
    blocked: 4
  });
  expect(res.stdout).not.toContain('secret-test');
});
it('does not ignore tiny but real price changes', ctx => {
  const {
    db,
    run,
    window,
    save
  } = fixture(ctx);
  db.exec('UPDATE usageHistory SET cost=0; UPDATE usageDaily SET data=json_set(data,\'$.cost\',0)');
  for (const key of Object.keys(window.rates)) window.rates[key] = 1e-13;
  save();
  expect(JSON.parse(run().stdout).windows[0].changed).toBe(4);
});
it('blocks endpoint attribution when a duplicate filled a formerly unknown endpoint', ctx => {
  const {
    db,
    run
  } = fixture(ctx);
  const day = JSON.parse(db.prepare('SELECT data FROM usageDaily').get().data);
  day.byEndpoint['Unknown|m|codex'] = {
    cost: 0,
    requests: 1
  };
  day.byEndpoint['/v1|m|codex'].requests = 3;
  db.prepare('UPDATE usageDaily SET data=?').run(JSON.stringify(day));
  expect(run().status).not.toBe(0);
});
it('blocks missing cache detail and ambiguous Gemini reasoning', ctx => {
  const {
    db,
    run,
    window,
    save
  } = fixture(ctx);
  db.exec("UPDATE usageHistory SET tokens=json_remove(tokens,'$.cache_creation_input_tokens')");
  expect(run().status).not.toBe(0);
  db.exec("UPDATE usageHistory SET tokens=json_set(tokens,'$.cache_creation_input_tokens',0),provider='gemini'");
  window.provider = 'gemini';
  save();
  const report = JSON.parse(run().stdout);
  expect(report.windows[0].reasons['ambiguous Gemini reasoning']).toBe(4);
});
it('distinguishes cache reads, writes, and inclusive versus additional reasoning', ctx => {
  const {
    db,
    run,
    window,
    save
  } = fixture(ctx);
  db.exec("UPDATE usageHistory SET tokens=json_set(tokens,'$.cached_tokens',100000,'$.cache_creation_input_tokens',200000)");
  window.rates.reasoning = 3;
  save();
  expect(JSON.parse(run().stdout).windows[0].newTotal).toBeCloseTo(4 * (1.4 + 0.5 + 0.5 + 0.15));
  window.reasoning = 'additional';
  save();
  expect(JSON.parse(run().stdout).windows[0].newTotal).toBeCloseTo(4 * (1.4 + 0.5 + 1 + 0.15));
});
it('discovers all retained dates and models, prices Terra/Luna review aliases and reports unpriced calls',ctx=>{
 const {db,dir}=fixture(ctx);
 db.exec(`UPDATE usageHistory SET model=CASE id WHEN 1 THEN 'gpt-6.1-terra' WHEN 2 THEN 'gpt-6-luna-review' ELSE 'unlisted-model' END`);
 const day=JSON.parse(db.prepare('SELECT data FROM usageDaily').get().data);
 for(const group of ['byModel','byEndpoint','byApiKey'])for(const [k,v] of Object.entries(day[group]))for(const model of ['gpt-6.1-terra','gpt-6-luna-review'])day[group][k.replace('m|codex',model+'|codex')]=v;
 db.prepare('UPDATE usageDaily SET data=?').run(JSON.stringify(day));
 const run=spawnSync(process.execPath,['scripts/reprice-usage.mjs','--db',join(dir,'data.sqlite'),'--timezone','UTC'],{encoding:'utf8'});
 const report=JSON.parse(run.stdout);expect(run.status).not.toBe(0);expect(report.windows.map(w=>w.matched).reduce((a,b)=>a+b,0)).toBe(5);expect(report.windows.find(w=>w.model==='gpt-6-luna-review')).toMatchObject({matched:1,newTotal:0.15});expect(report.windows.find(w=>w.model==='gpt-6.1-terra')).toMatchObject({matched:1,newTotal:1.5});expect(report.windows.find(w=>w.model==='unlisted-model')).toMatchObject({matched:3,blocked:3});
});
it('explicit zero fallback applies only to absent rates and updates daily costs',ctx=>{
 const {db,dir}=fixture(ctx); db.exec('DELETE FROM usageHistory WHERE id=5');
 const go=(...args)=>spawnSync(process.execPath,['scripts/reprice-usage.mjs','--db',join(dir,'data.sqlite'),'--timezone','UTC','--zero-unpriced',...args],{encoding:'utf8'});
 const p=go();expect(p.status,p.stderr).toBe(0);const report=JSON.parse(p.stdout);expect(report.windows[0]).toMatchObject({zeroFallback:true,matched:4,newTotal:0,changed:3});expect(go('--apply',report.review).status).toBe(0);expect(db.prepare('SELECT sum(cost) AS n FROM usageHistory').get().n).toBe(0);expect(JSON.parse(db.prepare('SELECT data FROM usageDaily').get().data).cost).toBe(0);db.exec("UPDATE usageHistory SET tokens='{}'");expect(go().status).not.toBe(0);
});
