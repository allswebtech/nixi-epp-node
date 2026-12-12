// A long-running worker: one session, poll messages every minute, hello every 20 s so the
// registry (which ends a session after 30 s without a command) keeps it open. Ctrl+C to stop.
//   node examples/poll-worker.mjs
import { NixiEppClient, isNixiEppError } from 'nixi-epp';

import { options } from './options.mjs';

const client = new NixiEppClient(options);
let stopping = false;
process.on('SIGINT', () => {
  stopping = true;
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

while (!stopping) {
  try {
    if (!client.connected) await client.connect();
    for (;;) {
      const m = await client.poll.request();
      if (m.count === 0) break;
      console.log(`[${m.qDate}] ${m.text}${m.transfer ? ` (${m.transfer.name}: ${m.transfer.trStatus})` : ''}`);
      await client.poll.ack(m.id);
    }
    for (let i = 0; i < 3 && !stopping; i++) {
      await sleep(20_000);
      await client.hello();
    }
  } catch (err) {
    if (!isNixiEppError(err) || !err.retryable) throw err;
    console.error(`${err.kind}: ${err.message}; reconnecting in 30 s`);
    await client.close();
    await sleep(30_000);
  }
}
await client.close();
