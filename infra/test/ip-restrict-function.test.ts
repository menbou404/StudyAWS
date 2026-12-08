import { buildIpRestrictCode } from '../lib/ip-restrict-function';

function compileHandler(allowedCidrs: string[]) {
  const code = buildIpRestrictCode(allowedCidrs);
  return new Function(`${code}\nreturn handler;`)() as (event: {
    viewer?: { ip?: string };
    request: { uri: string };
  }) => { uri?: string; statusCode?: number };
}

describe('buildIpRestrictCode', () => {
  test('許可した CIDR に一致する IPv4 だけを通し、それ以外は 403 にする', () => {
    const handler = compileHandler(['203.0.113.10/32', '198.51.100.0/24']);
    const req = { uri: '/api/targets' };

    expect(handler({ viewer: { ip: '203.0.113.10' }, request: req })).toBe(req);
    expect(handler({ viewer: { ip: '198.51.100.42' }, request: req })).toBe(req);

    expect(handler({ viewer: { ip: '203.0.113.11' }, request: req }).statusCode).toBe(403);
    expect(handler({ viewer: { ip: '198.51.101.1' }, request: req }).statusCode).toBe(403);
    expect(handler({ viewer: { ip: '2001:db8::1' }, request: req }).statusCode).toBe(403);
    expect(handler({ viewer: {}, request: req }).statusCode).toBe(403);
  });

  test('allowedCidrs が空のときはすべてのアクセスを 403 で拒否する', () => {
    const handler = compileHandler([]);
    const req = { uri: '/' };

    expect(handler({ viewer: { ip: '203.0.113.10' }, request: req }).statusCode).toBe(403);
    expect(handler({ viewer: { ip: '127.0.0.1' }, request: req }).statusCode).toBe(403);
  });

  test('/0 を含む CIDR は拒否する', () => {
    expect(() => buildIpRestrictCode(['0.0.0.0/0'])).toThrow('/0');
  });
});
