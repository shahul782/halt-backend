// Prints the route table (markdown) by reading the route files. `npm run routes > docs/ROUTES.md`
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'routes');
const surfaces = [
  { file: 'tourist.js', prefix: '/v1/t', title: 'Tourist', audience: 'tourist', guard: 'tourist token' },
  { file: 'partner.js', prefix: '/v1/p', title: 'Partner (hotel, bike shop, parking)', audience: 'partner', guard: 'partner token' },
  { file: 'ops.js', prefix: '/v1/ops', title: 'Ops and admin', audience: 'ops', guard: 'ops token' },
  { file: 'hooks.js', prefix: '/v1/hooks', title: 'Webhooks', audience: null, guard: 'provider signature' },
];

const out = ['# Route table', '', 'Generated from `src/routes`. Do not edit by hand.', ''];
for (const s of surfaces) {
  const src = fs.readFileSync(path.join(dir, s.file), 'utf8');
  const rows = [];
  if (s.audience) {
    const ops = s.audience === 'ops';
    rows.push(['POST', '/auth/otp', 'public', ops ? 'email login code' : 'phone login code']);
    rows.push(['POST', '/auth/verify', 'public', 'exchange code for tokens']);
    if (!ops) rows.push(['POST', '/auth/register', 'public', 'sign up with email, phone and password' + (s.prefix === '/v1/p' ? ' (optional business profile)' : '')]);
    rows.push(['POST', '/auth/login', 'public', 'email or phone plus password']);
    rows.push(['POST', '/auth/forgot-password', 'public', 'email a reset link']);
    rows.push(['POST', '/auth/set-password', 'public', 'new password from a reset or invite link']);
    rows.push(['POST', '/auth/change-password', 'token', 'change password while signed in']);
    rows.push(['POST', '/auth/refresh', 'public', 'rotate refresh token']);
    rows.push(['POST', '/auth/logout', 'public', 'revoke refresh token']);
  }
  const re = /router\.(get|post|put|delete)\(\s*(?:\n\s*)?(?:'([^']+)'|`([^`]+)`)((?:(?!router\.)[\s\S])*?)(?=async\s*\(|\n\);|=>|addToCart)/g;
  for (const m of src.matchAll(re)) {
    const [, method, p1, p2, rest] = m;
    const route = p1 ?? p2;
    if (route.includes('${')) continue;
    const notes = [];
    const roles = rest.match(/role\(([^)]*)\)/);
    if (roles) notes.push(`role: ${roles[1].replace(/'/g, '')}`);
    if (/\bowner\b/.test(rest)) notes.push('owner only');
    else if (/\bmanager\b/.test(rest)) notes.push('owner or manager');
    if (/idempotent\(\)/.test(rest)) notes.push('Idempotency-Key');
    if (/requireApproved/.test(rest)) notes.push('approved business');
    rows.push([method.toUpperCase(), route, s.guard, notes.join(', ')]);
  }
  if (s.file === 'tourist.js') {
    // search routes are registered in a loop
    for (const [p, what] of [['/stays', 'rooms'], ['/bikes', 'bike models'], ['/parking', 'parking zones']]) {
      rows.push(['GET', p, 'public', `search ${what}`]);
      rows.push(['GET', `${p}/:id`, 'public', 'detail with live availability']);
    }
  }
  out.push(`## ${s.title}`, '', `Base path \`${s.prefix}\`. Auth: ${s.guard}.`, '', '| Method | Path | Access | Notes |', '| --- | --- | --- | --- |');
  const seen = new Set();
  for (const [m, p, a, n] of rows) {
    const k = `${m} ${p}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(`| ${m} | \`${s.prefix}${p}\` | ${a} | ${n} |`);
  }
  out.push('');
}
console.log(out.join('\n'));
