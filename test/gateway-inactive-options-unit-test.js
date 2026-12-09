const test = require('tape');
const {buildSnapshot, findInactiveGateway, loadSnapshot} = require('../lib/gateway-inactive-options');

const rows = [
  {sip_realm: 'A.example.com', voip_carrier_sid: 'c1', ipv4: '10.0.0.0', netmask: 24, is_active: 1},
  {sip_realm: 'A.example.com', voip_carrier_sid: 'c1', ipv4: '10.0.0.7', netmask: 32, is_active: 0},
  {sip_realm: 'a.example.com', voip_carrier_sid: 'c1', ipv4: '10.0.1.5', netmask: 32, is_active: 0},
  {sip_realm: 'a.example.com', voip_carrier_sid: 'c1', ipv4: '10.0.1.5', netmask: 32, is_active: 1},
  {sip_realm: 'a.example.com', voip_carrier_sid: 'c1', ipv4: '10.0.2.0', netmask: 30, is_active: 0},
  {sip_realm: 'a.example.com', voip_carrier_sid: 'c1', ipv4: 'sip.carrier.example', netmask: 32, is_active: 0},
  {sip_realm: 'b.example.com', voip_carrier_sid: 'c2', ipv4: '10.0.0.7', netmask: 32, is_active: 1},
];

test('gateway-inactive OPTIONS: longest prefix decides, scoped to the realm', (t) => {
  const snap = buildSnapshot(rows);
  t.equal(findInactiveGateway(snap, 'a.example.com', '10.0.0.7')?.ipv4, '10.0.0.7',
    'inactive /32 inside an active /24 is rejected');
  t.equal(findInactiveGateway(snap, 'A.EXAMPLE.COM', '10.0.0.7')?.ipv4, '10.0.0.7', 'realm match ignores case');
  t.equal(findInactiveGateway(snap, 'a.example.com', '10.0.0.8'), null, 'other IP of the active /24 is accepted');
  t.equal(findInactiveGateway(snap, 'a.example.com', '10.0.1.5'), null, 'active and inactive /32 tie: active wins');
  t.equal(findInactiveGateway(snap, 'a.example.com', '10.0.2.3')?.ipv4, '10.0.2.0', 'inactive CIDR covers its range');
  t.equal(findInactiveGateway(snap, 'a.example.com', '10.0.2.4'), null, 'IP outside the inactive CIDR is accepted');
  t.equal(findInactiveGateway(snap, 'b.example.com', '10.0.0.7'), null, 'same IP active in another realm is accepted');
  t.equal(findInactiveGateway(snap, '172.31.1.1', '10.0.0.7'), null, 'R-URI that is not a realm is accepted');
  t.equal(findInactiveGateway(snap, undefined, '10.0.0.7'), null, 'missing host is accepted');
  t.equal(findInactiveGateway(snap, 'a.example.com', 'not-an-ip'), null, 'non-IPv4 source is accepted');
  t.equal(findInactiveGateway(new Map(), 'a.example.com', '10.0.0.7'), null, 'empty snapshot accepts everything');
  const all = buildSnapshot([{sip_realm: 'z.example.com', voip_carrier_sid: 'c1', ipv4: '0.0.0.0', netmask: 0, is_active: 0}]);
  t.equal(findInactiveGateway(all, 'z.example.com', '203.0.113.9')?.ipv4, '0.0.0.0', 'netmask 0 covers every IP');
  const multi = buildSnapshot([
    {sip_realm: 'm.example.com', voip_carrier_sid: 'c1', ipv4: '10.0.0.0', netmask: 24, is_active: 1},
    {sip_realm: 'm.example.com', voip_carrier_sid: 'c2', ipv4: '10.0.0.7', netmask: 32, is_active: 0},
    {sip_realm: 'm.example.com', voip_carrier_sid: 'c3', ipv4: '10.0.3.0', netmask: 24, is_active: 0},
    {sip_realm: 'm.example.com', voip_carrier_sid: 'c4', ipv4: '10.0.3.9', netmask: 32, is_active: 0},
  ]);
  t.equal(findInactiveGateway(multi, 'm.example.com', '10.0.0.7'), null,
    'another carrier still active for the source: accepted (its INVITEs still route)');
  t.equal(findInactiveGateway(multi, 'm.example.com', '10.0.3.9')?.ipv4, '10.0.3.9',
    'every carrier covering the source inactive: rejected');
  t.end();
});

test('gateway-inactive OPTIONS: snapshot holds only realms in scope of an inactive gateway', async(t) => {
  const calls = [];
  const results = [
    [[{account_sid: 'acct-a', service_provider_sid: 'sp-1'}, {account_sid: null, service_provider_sid: 'sp-2'}]],
    [[
      {account_sid: 'acct-a', service_provider_sid: 'sp-1', sip_realm: 'a.example.com'},
      {account_sid: 'acct-c', service_provider_sid: 'sp-2', sip_realm: 'c.example.com'},
    ]],
    [[
      {account_sid: 'acct-a', service_provider_sid: 'sp-1', ipv4: '10.0.0.7', netmask: 32, is_active: 0},
      {account_sid: 'acct-a', service_provider_sid: 'sp-1', ipv4: '10.0.0.0', netmask: 24, is_active: 1},
      {account_sid: null, service_provider_sid: 'sp-1', ipv4: '10.9.9.9', netmask: 32, is_active: 1},
      {account_sid: null, service_provider_sid: 'sp-2', ipv4: '10.5.5.5', netmask: 32, is_active: 0},
    ]],
  ];
  const sqls = [];
  const pool = {query: async(sql, params) => { sqls.push(sql); calls.push(params); return results.shift(); }};
  const snap = await loadSnapshot(pool);
  t.deepEqual([...snap.keys()].sort(), ['a.example.com', 'c.example.com'], 'only the two scoped realms are loaded');
  const count = (realm) => snap.get(realm).reduce((n, l) => n + l.length, 0);
  t.equal(count('a.example.com'), 3, 'realm a sees its own and its SP-wide gateways');
  t.equal(count('c.example.com'), 1, 'realm c sees only its SP-wide gateway');
  t.equal(findInactiveGateway(snap, 'c.example.com', '10.5.5.5')?.ipv4, '10.5.5.5', 'SP-wide inactive gateway applies');
  t.equal(findInactiveGateway(snap, 'a.example.com', '10.5.5.5'), null, 'another SP\'s gateway does not apply');
  t.deepEqual(calls[1], [['acct-a'], ['sp-2']], 'accounts looked up by owning account and SP-wide scope');
  t.ok(sqls.every((q) => q.timeout > 0), 'every snapshot query has a timeout');

  const empty = await loadSnapshot({query: async() => [[]]});
  t.equal(empty.size, 0, 'no inactive gateways: one query, empty snapshot');
  t.end();
});
