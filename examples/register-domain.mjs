// Register a domain: a contact, the name servers as host objects, then the domain.
//   node examples/register-domain.mjs example.in
import { NixiEppClient, isNixiEppError } from 'nixi-epp';

import { options } from './options.mjs';

const name = process.argv[2] ?? 'example.in';
const client = new NixiEppClient(options);

// A create whose answer is lost (a timeout) may still have landed, so its retry can answer
// 2302 "object exists". isOurs() then tells our own create from a name someone else holds.
const startedAt = new Date(Date.now() - 5 * 60_000); // a little earlier, for clock differences

async function createOnce(c, input) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await c.domain.create(input);
    } catch (err) {
      if (!isNixiEppError(err)) throw err;
      if (err.eppCode === 2302 && attempt > 1 && (await c.domain.isOurs(input.name, { registrant: input.registrant, createdAfter: startedAt }))) {
        return c.domain.info(input.name); // the first create landed
      }
      if (!err.retryable || attempt === 2) throw err;
      await c.connect(); // the failed session was closed: open a new one
    }
  }
}

try {
  const created = await client.withSession(async (c) => {
    const contact = await c.contact.create({
      name: 'Example Person',
      street: ['1 Example Road'],
      city: 'New Delhi',
      sp: 'Delhi',
      pc: '110001',
      cc: 'IN',
      voice: '+91.9876543210',
      email: 'person@example.in',
    });
    const nameservers = ['ns1.example.net', 'ns2.example.net'];
    await c.host.ensure(nameservers);
    const domain = await createOnce(c, {
      name,
      years: 1,
      registrant: contact.id,
      contacts: { admin: contact.id, tech: contact.id, billing: contact.id },
      nameservers,
    });
    await c.domain.setLock(name, true);
    return domain;
  });
  // Store created.authInfo safely: the registrant needs it to transfer the domain later.
  console.log(`${created.name} registered until ${created.date.exDate}${created.pending ? ' (pending)' : ''}`);
} catch (err) {
  if (isNixiEppError(err) && err.eppCode === 2302) console.error(`${name} is already registered by someone else`);
  else throw err;
} finally {
  await client.close(); // createOnce may have reopened the session with connect()
}
