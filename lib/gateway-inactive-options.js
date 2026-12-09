const envInt = (name, def, min, max) => {
  const v = Number(process.env[name] || def);
  return Number.isInteger(v) && v >= min && v <= max ? v : def;
};
const REFRESH_SECS = envInt('JAMBONES_INBOUND_GATEWAY_INACTIVE_REFRESH', 60, 5, 3600);
const STATUS = 503;
const QUERY_TIMEOUT_MS = 10000;
const LOG_EVERY_MS = 60000;

/* same variable as inbound's INVITE check: off | log | enforce; off means no DB work at all */
const getMode = () => {
  const mode = (process.env.JAMBONES_INBOUND_GATEWAY_INACTIVE || 'off').toLowerCase();
  return ['log', 'enforce'].includes(mode) ? mode : 'off';
};

const sqlAnyInactive = `SELECT 1 FROM sip_gateways sg JOIN voip_carriers vc ON vc.voip_carrier_sid = sg.voip_carrier_sid
WHERE sg.inbound = 1 AND sg.is_active = 0 AND vc.is_active = 1 AND vc.service_provider_sid IS NOT NULL
AND NOT COALESCE(vc.requires_register, 0) LIMIT 1`;

/* the carriers inbound can match by source IP */
const sqlInboundGateways = `SELECT sg.voip_carrier_sid, sg.ipv4, sg.netmask, sg.is_active, vc.requires_register
FROM sip_gateways sg JOIN voip_carriers vc ON vc.voip_carrier_sid = sg.voip_carrier_sid
WHERE sg.inbound = 1 AND vc.is_active = 1 AND vc.service_provider_sid IS NOT NULL`;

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
  const bits = netmask == null ? 32 : Number(netmask);
  if (base === null || !(bits >= 0 && bits <= 32)) return null;
  const size = 2 ** (32 - bits);
  const start = Math.floor(base / size) * size;
  return {start, end: start + size - 1, bits};
};

/* only dotted IPv4 gateways can match a source address; a registration trunk is never treated as down,
   since inbound lets its INVITEs through while the registration is live */
const toEntry = (r) => {
  const range = toRange(r.ipv4, r.netmask);
  if (!range) return null;
  const is_active = !!r.is_active || !!r.requires_register;
  return {...range, voip_carrier_sid: r.voip_carrier_sid, ipv4: r.ipv4, is_active};
};

/* inactive entries are kept apart so the common case (source in no inactive range) is a short scan */
const buildSnapshot = (rows) => {
  const all = rows.map(toEntry).filter(Boolean);
  return {all, inactive: all.filter((gw) => !gw.is_active)};
};

const covers = (gw, ip) => ip >= gw.start && ip <= gw.end;

/* as for INVITEs, each carrier's longest-prefix gateway decides (active wins a tie);
   the source is out of service only when no carrier covering it is active */
const findInactiveGateway = (snapshot, source_address) => {
  const ip = ipToInt(source_address || '');
  if (ip === null || !snapshot.inactive.some((gw) => covers(gw, ip))) return null;
  const best = new Map();
  for (const gw of snapshot.all) {
    if (!covers(gw, ip)) continue;
    const b = best.get(gw.voip_carrier_sid);
    if (!b || gw.bits > b.bits || (gw.bits === b.bits && gw.is_active && !b.is_active)) {
      best.set(gw.voip_carrier_sid, gw);
    }
  }
  const winners = [...best.values()];
  if (winners.length === 0 || winners.some((gw) => gw.is_active)) return null;
  return winners.sort((a, b) => b.bits - a.bits)[0];
};

const EMPTY = {all: [], inactive: []};

const loadSnapshot = async(pool) => {
  const query = (sql) => pool.query({sql, timeout: QUERY_TIMEOUT_MS});
  const [any] = await query(sqlAnyInactive);
  if (any.length === 0) return EMPTY;
  const [rows] = await query(sqlInboundGateways);
  return buildSnapshot(rows);
};

module.exports = ({srf, logger}) => {
  const mode = getMode();
  if (mode === 'off') return () => null;

  /* until the first load succeeds every OPTIONS gets 200; a failed refresh keeps the last good snapshot */
  let snapshot = EMPTY;
  const refresh = async() => {
    try {
      snapshot = await loadSnapshot(srf.locals.pool.promise());
      logger.debug({inactive: snapshot.inactive.length, gateways: snapshot.all.length},
        'gateway-inactive OPTIONS snapshot refreshed');
    } catch (err) {
      logger.error({err}, 'gateway-inactive OPTIONS snapshot refresh failed, keeping the previous one');
    }
  };
  /* the timer re-arms on its own so a slow refresh cannot stop the loop; one refresh at a time,
     unless the one in flight is stuck (e.g. waiting on an exhausted pool) */
  let refreshingSince = 0;
  const tick = () => {
    if (refreshingSince && Date.now() - refreshingSince < REFRESH_SECS * 3000) return;
    const started = refreshingSince = Date.now();
    refresh().finally(() => {
      if (refreshingSince === started) refreshingSince = 0;
    }).catch(() => {});
  };
  const schedule = () => {
    const jitter = Math.floor(Math.random() * REFRESH_SECS * 200);
    setTimeout(() => {
      tick();
      schedule();
    }, REFRESH_SECS * 1000 + jitter).unref();
  };
  tick();
  schedule();
  logger.info({mode, status: STATUS}, 'OPTIONS from an inactive inbound gateway is checked');

  /* carriers ping every few seconds: log each source at most once a minute */
  const lastLogged = new Map();
  const shouldLog = (key) => {
    const now = Date.now();
    if (now - (lastLogged.get(key) || 0) < LOG_EVERY_MS) return false;
    if (lastLogged.size > 10000) lastLogged.clear();
    lastLogged.set(key, now);
    return true;
  };

  /* returns the status to answer with, or null to keep the default 200 */
  return (req) => {
    const gw = findInactiveGateway(snapshot, req.source_address);
    if (!gw) return null;
    if (shouldLog(req.source_address)) {
      const info = {source_address: req.source_address, gateway: gw.ipv4, voip_carrier_sid: gw.voip_carrier_sid};
      logger.info(info, mode === 'log' ?
        'OPTIONS from an inactive inbound gateway: would be rejected in enforce mode' :
        `OPTIONS from an inactive inbound gateway: answering ${STATUS}`);
    }
    return mode === 'enforce' ? STATUS : null;
  };
};

module.exports.buildSnapshot = buildSnapshot;
module.exports.findInactiveGateway = findInactiveGateway;
module.exports.loadSnapshot = loadSnapshot;
