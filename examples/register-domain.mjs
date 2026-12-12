// Register a domain: a contact, the name servers as host objects, then the domain.
//   node examples/register-domain.mjs example.in
import { NixiEppClient, isNixiEppError } from 'nixi-epp';

import { options } from './options.mjs';

const name = process.argv[2] ?? 'example.in';
const client = new NixiEppClient(options);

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
    const domain = await c.domain.create({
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
  if (isNixiEppError(err) && err.eppCode === 2302) console.error(`${name} is already registered`);
  else throw err;
}
