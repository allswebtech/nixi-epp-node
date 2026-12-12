// Ask for a domain to move to your registrar, then follow it.
//   node examples/transfer-in.mjs example.in AUTH-CODE
import { NixiEppClient } from 'nixi-epp';

import { options } from './options.mjs';

const [name = 'example.in', authInfo] = process.argv.slice(2);
if (!authInfo) throw new Error('usage: transfer-in.mjs <domain> <auth code>');

const client = new NixiEppClient(options);
await client.withSession(async (c) => {
  const t = await c.domain.transferRequest(name, { authInfo, years: 1 });
  console.log(`${t.name}: ${t.trStatus}; the losing registrar acts by ${t.date.acDate}`);
  console.log('now:', (await c.domain.transferQuery(name)).trStatus);
});
