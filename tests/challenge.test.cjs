const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const vm = require('node:vm');
const fs = require('node:fs');

async function fixture(kind) {
  const sql = new DatabaseSync(':memory:');
  const kv = new Map();
  const storage = kind === 'KV' ? {
    get: async key => kv.get(key) ?? null,
    put: async (key, value) => kv.set(key, value),
    delete: async key => kv.delete(key)
  } : {
    prepare(query) {
      const stmt = sql.prepare(query);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        first: async () => stmt.get(...args) ?? null,
        run() { return { meta: { changes: stmt.run(...args).changes } }; }
      };
    },
    async batch(ops) {
      sql.exec('BEGIN');
      try { const res = ops.map(op => op.run()); sql.exec('COMMIT'); return res; }
      catch (error) { sql.exec('ROLLBACK'); throw error; }
    }
  };
  let now = Date.now();
  const sent = [];
  const src = fs.readFileSync(require.resolve('../worker-' + kind + '.js'), 'utf8');
  const app = vm.runInNewContext(src.replace('export default {', 'const worker = {') + `
    initConfig(env);
    generateMathProblem = () => ({ question:'test', answer:'07' });
    ${kind === 'D1' ? 'db = new Database(env.lan);' : ''}
    ;({ handleGuestMessage, onCallbackQuery, init: typeof initDatabase === 'function' && initDatabase })
  `, {
    crypto, Response, URLSearchParams, Date: class extends Date { static now() { return now; } },
    env: { lan: storage, BOT_TOKEN: 'dummy', BOT_SECRET: 'dummy', ADMIN_UID: '2' },
    async fetch(url, req) {
      sent.push(JSON.parse(req.body)); return {json: async () => ({ok:true})};
    }
  });
  if (app.init) assert.equal((await app.init(storage)).status, 200);
  const verified = () => kind === 'KV' ? kv.has('verified-1') :
    Boolean(sql.prepare('SELECT * FROM verified_users WHERE user_id=?').get('1'));
  return {
    verified, sent, advance: ms => now += ms,
    blocked: () => kind === 'KV' ? kv.has('isblocked-1') : !!sql.prepare('SELECT * FROM blocked_users').get(),
    async issue() {
      await app.handleGuestMessage({chat:{id:1},message_id:42});
      const buttons = sent.at(-1).reply_markup.inline_keyboard.flat();
      return { ok:buttons.find(b=>b.text==='07').callback_data, bad:buttons.find(b=>b.text!=='07').callback_data };
    },
    click: (data, id = 1) => app.onCallbackQuery({id:'cb',from:{id},message:{chat:{id},message_id:43},data})
  };
}

for (const kind of ['D1','KV']) {
  test(kind + ' 到期与同答案新题隔离', async () => {
    const f=await fixture(kind);
    const old=await f.issue();
    f.advance(300000);
    await f.click(old.ok);
    assert.equal(f.verified(),false);
    const next=await f.issue();
    assert.notEqual(old.ok,next.ok);
    await f.click(old.ok);
    await f.click(next.ok,3);
    assert.equal(f.verified(),false);
    await f.click(next.ok);
    assert.equal(f.verified(),true);
    await f.click(next.ok);
    assert.equal(f.sent.filter(x=>x.text?.includes('验证成功')).length,1);
  });
  test(kind + ' 失败达到阈值后不能通过，旧题不计次',async()=>{
    const f=await fixture(kind);
    const {ok,bad}=await f.issue();
    assert.match(bad,/^verify_[0-9a-f]{32}_\d{2}$/);
    await f.click('verify_07_07');
    assert.equal(f.verified(),false);
    for(let i=0;i<9;i++)await f.click(bad);
    assert.equal(f.blocked(),false);
    await f.click(bad);
    assert.equal(f.blocked(),true);
    await f.click(ok);
    assert.equal(f.verified(),false);
  });
  test(kind + ' 答错不延长原有效期',async()=>{
    const f=await fixture(kind);
    const {ok,bad}=await f.issue();
    f.advance(299000);
    await f.click(bad);
    f.advance(1000);
    await f.click(ok);
    assert.equal(f.verified(),false);
  });
}
