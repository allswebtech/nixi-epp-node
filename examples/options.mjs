// Shared settings for the examples, from environment variables:
//   NIXI_ENV=ote|production  NIXI_CLIENT_ID  NIXI_PASSWORD
//   NIXI_CERT and NIXI_KEY (file paths or PEM text)  NIXI_KEY_PASSPHRASE (optional)
export const options = {
  environment: process.env.NIXI_ENV ?? 'ote',
  clientId: process.env.NIXI_CLIENT_ID ?? 'example_in',
  password: process.env.NIXI_PASSWORD,
  certificate: process.env.NIXI_CERT ?? '/etc/nixi-epp/client.crt',
  privateKey: process.env.NIXI_KEY ?? '/etc/nixi-epp/client.key',
  ...(process.env.NIXI_KEY_PASSPHRASE ? { passphrase: process.env.NIXI_KEY_PASSPHRASE } : {}),
  contactIdPrefix: process.env.NIXI_CONTACT_PREFIX ?? 'EX',
};
