const test = require('tape');
const {getUniqueGateways} = require('../lib/sip-trunk-register');

test('getUniqueGateways does not log carrier passwords', (t) => {
  const lines = [];
  const logger = {info: (obj, msg) => lines.push(JSON.stringify(obj) + ' ' + msg)};
  const carrier = {register_username: 'user', register_password: 's3cret'};
  const gw = {ipv4: '192.0.2.1', sip_realm: 'example.com', carrier};
  const out = getUniqueGateways([gw, {...gw}, {...gw, carrier: {register_username: 'user'}}], logger);
  t.equal(out.length, 1, 'duplicates and gateways without a password are dropped');
  t.ok(lines.some((l) => l.includes('Found 2 duplicate gateways')), 'duplicate count is still logged');
  t.ok(lines.some((l) => l.includes('192.0.2.1:example.com:user')), 'gateway is still identified');
  t.notOk(lines.some((l) => l.includes('s3cret')), 'password is not logged');
  t.end();
});
