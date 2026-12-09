const {parseUri} = require('drachtio-srf');

const envInt = (name, def, min, max) => {
  const v = Number(process.env[name] || def);
  return Number.isInteger(v) && v >= min && v <= max ? v : def;
};
const REFRESH_SECS = envInt('JAMBONES_OPTIONS_GATEWAY_INACTIVE_REFRESH', 60, 5, 3600);
const STATUS = envInt('JAMBONES_OPTIONS_GATEWAY_INACTIVE_STATUS', 503, 400, 699);

/* off | log | enforce; off means this module does no DB work at all */
const getMode = () => {
  const mode = (process.env.JAMBONES_OPTIONS_GATEWAY_INACTIVE || 'off').toLowerCase();
  return ['log', 'enforce'].includes(mode) ? mode : 'off';
};

const sqlInactiveScopes = `SELECT DISTINCT vc.account_sid, vc.service_provider_sid
FROM sip_gateways sg JOIN voip_carriers vc ON vc.voip_carrier_sid = sg.voip_carrier_sid
WHERE sg.inbound = 1 AND sg.is_active = 0 AND vc.is_active = 1`;

const ipToInt = (ip) => {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
};

const toRange = (ipv4, netmask) => {
  const base = ipToInt(ipv4);
  const bits = Number(netmask || 32);
  if (base === null || !(bits >= 0 && bits <= 32)) return null;
  const size = 2 ** (32 - bits);
  const start = Math.floor(base / size) * size;
  return {start, end: start + size - 1, bits};
};

/* only dotted IPv4 gateways can match a source address */
const buildSnapshot = (rows) => {
  const realms = new Map();
  for (const r of rows) {
    const range = toRange(r.ipv4, r.netmask);
    if (!range || !r.sip_realm) continue;
    const realm = r.sip_realm.toLowerCase();
    if (!realms.has(realm)) realms.set(realm, []);
    const {voip_carrier_sid, ipv4} = r;
    realms.get(realm).push({...range, voip_carrier_sid, ipv4, is_active: !!r.is_active});
  }
  return realms;
};

/* as for INVITEs, each carrier's longest-prefix gateway decides (active wins a tie);
   the source is out of service only when no carrier covering it is active */
const findInactiveGateway = (snapshot, realm, source_address) => {
  const gws = snapshot.get((realm || '').toLowerCase());
  const ip = ipToInt(source_address || '');
  if (!gws || ip === null) return null;
  const best = new Map();
  for (const gw of gws) {
    if (ip < gw.start || ip > gw.end) continue;
    const b = best.get(gw.voip_carrier_sid);
    if (!b || gw.bits > b.bits || (gw.bits === b.bits && gw.is_active && !b.is_active)) {
      best.set(gw.voip_carrier_sid, gw);
    }
  }
  const winners = [...best.values()];
  if (winners.length === 0 || winners.some((gw) => gw.is_active)) return null;
  return winners.sort((a, b) => b.bits - a.bits)[0];
};

const loadSnapshot = async(pool) => {
  const [scopes] = await pool.query(sqlInactiveScopes);
  if (scopes.length === 0) return new Map();
  const accountSids = [...new Set(scopes.filter((s) => s.account_sid).map((s) => s.account_sid))];
  const spSids = [...new Set(scopes.filter((s) => !s.account_sid).map((s) => s.service_provider_sid))];

  const where = [];
  const params = [];
  if (accountSids.length) {
    where.push('account_sid IN (?)');
    params.push(accountSids);
  }
  if (spSids.length) {
    where.push('service_provider_sid IN (?)');
    params.push(spSids);
  }
  const [accounts] = await pool.query(
    `SELECT account_sid, service_provider_sid, sip_realm FROM accounts
WHERE sip_realm IS NOT NULL AND is_active = 1 AND (${where.join(' OR ')})`, params);
  if (accounts.length === 0) return new Map();

  const [gateways] = await pool.query(
    `SELECT vc.account_sid, vc.service_provider_sid, sg.voip_carrier_sid, sg.ipv4, sg.netmask, sg.is_active
FROM sip_gateways sg JOIN voip_carriers vc ON vc.voip_carrier_sid = sg.voip_carrier_sid
WHERE sg.inbound = 1 AND vc.is_active = 1
AND (vc.account_sid IN (?) OR (vc.account_sid IS NULL AND vc.service_provider_sid IN (?)))`,
    [accounts.map((a) => a.account_sid), [...new Set(accounts.map((a) => a.service_provider_sid))]]);

  const rows = [];
  for (const a of accounts) {
    for (const gw of gateways) {
      const inScope = gw.account_sid ? gw.account_sid === a.account_sid :
        gw.service_provider_sid === a.service_provider_sid;
      if (inScope) rows.push({...gw, sip_realm: a.sip_realm});
    }
  }
  return buildSnapshot(rows);
};

module.exports = ({srf, logger}) => {
  const mode = getMode();
  if (mode === 'off') return () => null;

  /* until the first load succeeds every OPTIONS gets 200; a failed refresh keeps the last good snapshot */
  let snapshot = new Map();
  const refresh = async() => {
    try {
      snapshot = await loadSnapshot(srf.locals.pool.promise());
      logger.debug({realms: snapshot.size}, 'gateway-inactive OPTIONS snapshot refreshed');
    } catch (err) {
      logger.error({err}, 'gateway-inactive OPTIONS snapshot refresh failed, keeping the previous one');
    }
  };
  const schedule = () => {
    const jitter = Math.floor(Math.random() * REFRESH_SECS * 200);
    setTimeout(async() => {
      await refresh();
      schedule();
    }, REFRESH_SECS * 1000 + jitter).unref();
  };
  refresh().then(schedule).catch(() => {});
  logger.info({mode, status: STATUS}, 'OPTIONS to an account sip realm from an inactive inbound gateway is checked');

  /* returns the status to answer with, or null to keep the default 200 */
  return (req) => {
    let host;
    try {
      host = parseUri(req.uri)?.host;
    } catch {
      return null;
    }
    const gw = findInactiveGateway(snapshot, host, req.source_address);
    if (!gw) return null;
    const info = {source_address: req.source_address, realm: host, gateway: gw.ipv4};
    if (mode === 'log') {
      logger.info(info, 'OPTIONS from an inactive inbound gateway: would be rejected in enforce mode');
      return null;
    }
    logger.info(info, `OPTIONS from an inactive inbound gateway: answering ${STATUS}`);
    return STATUS;
  };
};

module.exports.buildSnapshot = buildSnapshot;
module.exports.findInactiveGateway = findInactiveGateway;
module.exports.loadSnapshot = loadSnapshot;
