const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { readSlotCapacity, capacityError } = require('../api/_capacity');

const tenant = { id: 'tenant', schedule: { 1: [['slot', 'Monday', '15:00', 'Teacher', '', 10]] } };
function client({ booked = 4, capacity = 10, count = 4, error = null } = {}) {
  const queries = [];
  return { queries, from(table) {
    const filters = [];
    const result = table === 'lesson_slots'
      ? { data: { id: 'slot', booked_count: booked, capacity }, error }
      : { count, error };
    const q = { select(...args) { queries.push({ table, args, filters }); return q; },
      eq(key, value) { filters.push([key, value]); return q; },
      neq(key, value) { filters.push([key, '!=', value]); return q; },
      single: async () => result, then: resolve => Promise.resolve(result).then(resolve) };
    return q;
  } };
}
test('reads exact active enrollment and checks control-panel capacity', async () => {
  const db = client();
  const info = await readSlotCapacity(db, tenant, 'slot');
  assert.equal(info.in_sync, true);
  assert.equal(info.actual_count, 4);
  assert.deepEqual(db.queries[1].args, ['id', { count: 'exact', head: true }]);
  for (const query of db.queries) assert.ok(query.filters.some(([key, value]) => key === 'tenant_id' && value === tenant.id));
  assert.ok(db.queries[1].filters.some(([key, op, value]) => key === 'status' && op === '!=' && value === 'נמחק'));
});
test('full-group error states the enrollment and limit', async () => {
  const info = await readSlotCapacity(client({ count:10,booked:10 }), tenant, 'slot');
  assert.match(capacityError(info).error, /10 תלמידים משובצים מתוך מכסה של 10/);
});
test('stale counters are reported as a sync problem, not as a full group', async () => {
  const info = await readSlotCapacity(client({ booked:10,count:4 }), tenant, 'slot');
  const result = capacityError(info);
  assert.equal(result.in_sync, false);
  assert.match(result.error, /אינם מסונכרנים/);
  assert.doesNotMatch(result.error, /הקבוצה מלאה/);
  assert.equal(result.actual_count, 4);
});
test('detects a mismatch between settings and the theory interface', async () => {
  const info = await readSlotCapacity(client({ capacity:8 }), tenant, 'slot');
  assert.equal(info.in_sync, false);
  assert.equal(info.configured_capacity, 10);
  assert.equal(info.capacity, 8);
});
test('query failure does not become a false capacity decision', async () => {
  assert.ok((await readSlotCapacity(client({ error:{message:'offline'},count:null }), tenant, 'slot')).error);
});

function handlerFor(row) {
  const mutations = [];
  const db = { from(table) {
    const q = { select(){return q;},eq(){return q;},single:async()=>({data:table==='tenants'?tenant:table==='tenant_auth'?{}:row}),
      update(value){mutations.push(value);return q;} };
    return q;
  }, rpc:async(name)=>{if(name==='verify_tenant_password')return {data:true};mutations.push(name);return {data:null};} };
  const context = { module:{exports:{}}, require(name) {
    if(name==='./_supabase')return {getServiceClient:()=>db};
    if(name==='./_schedule')return {parseScheduleText:()=>({})};
    if(name==='./_capacity')return {readSlotCapacity,capacityError};
    return require(name);
  }, console, Buffer };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../api/admin.js'),'utf8'),context);
  return { handler:context.module.exports, mutations };
}
for (const action of ['move','restore']) test(`${action} retry for the current assignment never changes occupancy`, async () => {
  const {handler,mutations} = handlerFor({lesson_slot_id:'slot',status:'פעיל',data:{}});
  let status, body;
  const response = {status(code){status=code;return this;},json(data){body=data;return this;}};
  await handler({method:'POST',headers:{},body:{tenantSlug:'test',action,id:'student',slot:'slot',password:'test'}},response);
  assert.equal(status,200);
  assert.equal(body.ok,true);
  assert.equal(mutations.length,0);
});
