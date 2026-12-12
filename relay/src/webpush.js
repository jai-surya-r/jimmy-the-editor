// Web Push without a payload: the push only wakes the phone app's service worker, which then fetches the new
// messages from this relay itself. So nothing Jimmy says passes through Apple's, Google's or Microsoft's push
// servers, and no payload encryption is needed: only the VAPID signature (RFC 8292) that proves the push comes
// from this relay.
//   VAPID_PUBLIC: the public key, an uncompressed P-256 point (65 bytes), base64url
//   VAPID_PRIVATE: the private key's d (32 bytes), base64url

export const b64u = {
  enc(bytes) {
    let s = '';
    for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  },
};

let cached = null; // { pub, key }
async function signingKey(env) {
  if (cached?.pub === env.VAPID_PUBLIC) return cached.key;
  const pub = b64u.dec(env.VAPID_PUBLIC);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC is not an uncompressed P-256 key');
  const jwk = { kty: 'EC', crv: 'P-256', d: env.VAPID_PRIVATE, x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), ext: true };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  cached = { pub: env.VAPID_PUBLIC, key };
  return key;
}

// the Authorization header for one push service (the JWT's audience is the push service's origin)
export async function vapidAuth(endpoint, env, subject) {
  const text = (o) => b64u.enc(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${text({ typ: 'JWT', alg: 'ES256' })}.${text({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  // WebCrypto's ECDSA signature is already r||s, the form a JWT wants
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await signingKey(env), new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${env.VAPID_PUBLIC}`;
}

// → the push service's HTTP status (201 sent; 404 / 410: the subscription is gone)
export async function sendPush(sub, env, subject) {
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(sub.endpoint, env, subject), TTL: '86400', Urgency: 'high' },
    body: new Uint8Array(0),
    signal: AbortSignal.timeout(8000),
  });
  return res.status;
}
