/**
 * The part of a network address that belongs to one customer: all of an IPv4 address, or the first 64
 * bits of an IPv6 one, whose other half anyone can change at will. Some customers get all the addresses
 * that share their first 48 bits.
 */
export function addressBlock(address: string, bits: 48 | 64 = 64): string {
  // Node writes an IPv4 address this way when the server also listens on IPv6.
  const ipv4 = address.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ipv4.includes(':')) return ipv4;
  const [start = '', end] = address.split('::');
  const groups = start === '' ? [] : start.split(':');
  if (end !== undefined) {
    const after = end === '' ? 0 : end.split(':').length;
    while (groups.length + after < 8) groups.push('0');
  }
  return groups.slice(0, bits / 16).join(':');
}
