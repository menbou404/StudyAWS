import { parseAllowedCidrs } from './allowed-cidrs';

function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

/**
 * CloudFront Functions（JS 2.0）で IPv4 CIDR によるアクセス制限を行うコードを生成する。
 *
 * CloudFront にはセキュリティグループを付けられないため、WAF の月額固定費を避けつつ
 * Phase 4〜7 と同じ allowedCidrs（未指定なら全拒否、/0 は拒否）で入口を守る。
 */
export function buildIpRestrictCode(allowedCidrs: string[]): string {
  const validated = parseAllowedCidrs(allowedCidrs.join(','));
  const ranges = validated.map(cidr => {
    const [ip, prefixText] = cidr.split('/');
    const prefix = Number(prefixText);
    const mask = (~0 << (32 - prefix)) >>> 0;
    const network = (ipv4ToUint32(ip) & mask) >>> 0;
    return [network, mask] as const;
  });

  // CloudFront Functions のエッジ実行時は標準の JS 2.0 サブセットのみ利用可能。
  return [
    `var RANGES = ${JSON.stringify(ranges)};`,
    'function ipv4ToInt(ip) {',
    '  var parts = ip.split(".");',
    '  if (parts.length !== 4) return -1;',
    '  var n = 0;',
    '  for (var i = 0; i < 4; i++) {',
    '    if (!/^(0|[1-9]\\d{0,2})$/.test(parts[i])) return -1;',
    '    var v = Number(parts[i]);',
    '    if (v > 255) return -1;',
    '    n = ((n * 256) + v) >>> 0;',
    '  }',
    '  return n;',
    '}',
    'function handler(event) {',
    '  var ip = event.viewer && event.viewer.ip ? event.viewer.ip : "";',
    '  var ipInt = ipv4ToInt(ip);',
    '  if (ipInt >= 0) {',
    '    for (var i = 0; i < RANGES.length; i++) {',
    '      if (((ipInt & RANGES[i][1]) >>> 0) === RANGES[i][0]) {',
    '        return event.request;',
    '      }',
    '    }',
    '  }',
    '  return {',
    '    statusCode: 403,',
    '    statusDescription: "Forbidden",',
    '    headers: { "content-type": { value: "text/plain; charset=utf-8" } },',
    '    body: "Forbidden"',
    '  };',
    '}',
  ].join('\n');
}
