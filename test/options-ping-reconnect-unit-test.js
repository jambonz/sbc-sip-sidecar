const test = require('tape');
const clearModule = require('clear-module');

/* drachtio-srf re-emits 'connect' on every reconnect, so app.js calls this module again each time.
   It must keep a single ping loop, not add one per reconnect. */
test('options ping: a drachtio reconnect does not start another ping loop', async(t) => {
  clearModule('../lib/sip-trunk-options-ping');
  const startOptionsPing = require('../lib/sip-trunk-options-ping');
  const logger = require('pino')({level: 'silent'});

  let lookups = 0;
  const srf = {
    locals: {
      dbHelpers: {
        lookupSipGatewaysByFilters: async() => {
          lookups++;
          return [];
        }
      }
    }
  };

  const realSetInterval = global.setInterval;
  const loops = [];
  global.setInterval = (fn) => {
    loops.push(fn);
    return {};
  };
  try {
    await startOptionsPing(logger, srf);  // first connect
    await startOptionsPing(logger, srf);  // reconnect
    await startOptionsPing(logger, srf);  // reconnect
  } finally {
    global.setInterval = realSetInterval;
  }

  t.equal(loops.length, 1, 'only one ping loop is running after two reconnects');
  await loops[0]();
  t.equal(lookups, 1, 'the surviving loop still looks up gateways to ping');
  t.end();
});
