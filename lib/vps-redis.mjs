import Redis from 'ioredis';

let connection;

function connectedClient() {
  if (connection) return connection;
  const { host, port, ca, cert, key, password } = JSON.parse(process.env.ALICE_REDIS_VPS);
  if (![host, ca, cert, key, password].every(value => typeof value === 'string' && value.length)
      || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('storage_unavailable');
  const client = new Redis({
    host, port, username: 'alice', password,
    tls: { ca, cert, key, servername: 'alice-storage.internal', rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    lazyConnect: true, connectTimeout: 2500, enableReadyCheck: false, disableClientInfo: true,
    enableOfflineQueue: false, autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0,
    retryStrategy: () => null
  });
  // Provider errors can contain private details. Callers receive only the stable storage error.
  client.on('error', () => {});
  const ready = client.connect().then(() => client);
  connection = ready;
  const clear = () => { if (connection === ready) connection = undefined; };
  client.once('end', clear);
  ready.catch(clear);
  return ready;
}

export async function vpsRedis(commands, timeout) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('storage_unavailable')), timeout);
  });
  try {
    const client = await Promise.race([connectedClient(), deadline]);
    const batch = client.pipeline();
    for (const [command, ...args] of commands) batch.call(command, ...args);
    const rows = await Promise.race([batch.exec(), deadline]);
    if (!Array.isArray(rows) || rows.length !== commands.length || rows.some(([error]) => error)) {
      throw new Error('storage_unavailable');
    }
    return rows.map(([, result]) => result);
  } catch {
    // A write might already have reached Redis. Never replay it against either store.
    throw new Error('storage_unavailable');
  } finally {
    clearTimeout(timer);
  }
}
