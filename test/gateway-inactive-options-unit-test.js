const test = require('tape');
const {buildSnapshot, findInactiveGateway, loadSnapshot} = require('../lib/gateway-inactive-options');

const gw = (voip_carrier_sid, ipv4, netmask, is_active, requires_register = 0) =>
  ({voip_carrier_sid, ipv4, netmask, is_active, requires_register});

test('gateway-inactive OPTIONS: decided by source IP, longest prefix per carrier', (t) => {
  const snap = buildSnapshot([
    gw('c1', '10.0.0.0', 24, 1),
    gw('c1', '10.0.0.7', 32, 0),
    gw('c1', '10.0.1.5', 32, 0),
    gw('c1', '10.0.1.5', 32, 1),
    gw('c1', '10.0.2.0', 30, 0),
    gw('c1', 'sip.carrier.example', 32, 0),
  ]);
  t.equal(findInactiveGateway(snap, '10.0.0.7')?.ipv4, '10.0.0.7', 'inactive /32 inside an active /24 is rejected');
  t.equal(findInactiveGateway(snap, '10.0.0.8'), null, 'other IP of the active /24 is accepted');
  t.equal(findInactiveGateway(snap, '10.0.1.5'), null, 'active and inactive /32 tie: active wins');
  t.equal(findInactiveGateway(snap, '10.0.2.3')?.ipv4, '10.0.2.0', 'inactive CIDR covers its range');
  t.equal(findInactiveGateway(snap, '10.0.2.4'), null, 'IP outside the inactive CIDR is accepted');
  t.equal(findInactiveGateway(snap, '192.0.2.1'), null, 'IP in no gateway is accepted');
  t.equal(findInactiveGateway(snap, 'not-an-ip'), null, 'non-IPv4 source is accepted');
  t.equal(snap.all.length, 5, 'hostname gateways are dropped');
  t.equal(findInactiveGateway(buildSnapshot([]), '10.0.0.7'), null, 'empty snapshot accepts everything');
  const all = buildSnapshot([gw('c1', '0.0.0.0', 0, 0)]);
  t.equal(findInactiveGateway(all, '203.0.113.9')?.ipv4, '0.0.0.0', 'netmask 0 covers every IP');
  t.end();
});

test('gateway-inactive OPTIONS: an IP shared by several carriers', (t) => {
  const snap = buildSnapshot([
    gw('c1', '10.0.0.0', 24, 1),
    gw('c2', '10.0.0.7', 32, 0),
    gw('c3', '10.0.3.0', 24, 0),
    gw('c4', '10.0.3.9', 32, 0),
    gw('c5', '10.0.4.4', 32, 0),
    gw('c6', '10.0.4.4', 32, 0, 1),
  ]);
  t.equal(findInactiveGateway(snap, '10.0.0.7'), null,
    'another carrier (any tenant) still active for the source: accepted');
  t.equal(findInactiveGateway(snap, '10.0.3.9')?.ipv4, '10.0.3.9', 'every carrier covering the source inactive: rejected');
  t.equal(findInactiveGateway(snap, '10.0.4.4'), null,
    'a registration trunk on the same IP counts as active, so the IP is accepted');
  t.equal(findInactiveGateway(buildSnapshot([gw('c6', '10.0.4.4', 32, 0, 1)]), '10.0.4.4'), null,
    'inactive gateway of a registration trunk is never rejected');
  t.end();
});

test('gateway-inactive OPTIONS: snapshot loading', async(t) => {
  const sqls = [];
  const results = [
    [[{1: 1}]],
    [[gw('c1', '10.0.0.7', 32, 0), gw('c1', '10.0.0.0', 24, 1), gw('c2', '10.5.5.5', 32, 0)]],
  ];
  const snap = await loadSnapshot({query: async(q) => { sqls.push(q); return results.shift(); }});
  t.equal(snap.all.length, 3, 'all inbound gateways loaded');
  t.equal(snap.inactive.length, 2, 'inactive gateways indexed apart');
  t.ok(sqls.every((q) => q.timeout > 0), 'every snapshot query has a timeout');
  t.ok(/requires_register/.test(sqls[0].sql), 'registration trunks do not trigger a load');

  let n = 0;
  const empty = await loadSnapshot({query: async() => { n++; return [[]]; }});
  t.equal(empty.all.length + n, 1, 'no inactive gateways: one query, empty snapshot');
  t.end();
});
