'use strict';

const crypto = require('crypto');

function base64UrlDecodeToBuffer(segment) {
  const normalized = String(segment || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function base64UrlDecodeJson(segment) {
  return JSON.parse(base64UrlDecodeToBuffer(segment).toString('utf8'));
}

function timingSafeEqualString(a, b) {
  const aBuf = Buffer.from(String(a || ''));
  const bBuf = Buffer.from(String(b || ''));
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function verifyHs256Jwt(token, { secret, expectedIssuer = null, clockToleranceSeconds = 30 } = {}) {
  if (!token || typeof token !== 'string') throw new Error('JWT missing');
  if (!secret || typeof secret !== 'string') throw new Error('JWT secret missing');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('JWT format invalid');
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = base64UrlDecodeJson(headerPart);
  if (!header || header.alg !== 'HS256') {
    throw new Error('JWT algorithm unsupported');
  }
  const data = `${headerPart}.${payloadPart}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(data).digest();
  const actualSig = base64UrlDecodeToBuffer(signaturePart);
  if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    throw new Error('JWT signature invalid');
  }
  const payload = base64UrlDecodeJson(payloadPart);
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp !== undefined && Number(payload.exp) < (now - clockToleranceSeconds)) {
    throw new Error('JWT expired');
  }
  if (payload.nbf !== undefined && Number(payload.nbf) > (now + clockToleranceSeconds)) {
    throw new Error('JWT not active');
  }
  if (expectedIssuer && payload.iss !== undefined && String(payload.iss) !== String(expectedIssuer)) {
    throw new Error('JWT issuer mismatch');
  }
  return { header, payload };
}

function pickString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function extractRoomNameFromVoiceKitResponse(voicekitResponse) {
  if (!voicekitResponse || typeof voicekitResponse !== 'object') return null;
  const data = voicekitResponse.data && typeof voicekitResponse.data === 'object' ? voicekitResponse.data : null;
  return pickString(
    data && data.room_name,
    data && data.roomName,
    data && data.room,
    voicekitResponse.room_name,
    voicekitResponse.roomName,
    voicekitResponse.room,
  );
}

function extractRoomNameFromVerifiedPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const video = payload.video && typeof payload.video === 'object' ? payload.video : null;
  return pickString(video && video.room, payload.room);
}

function resolveTrustedLivekitRoomIdentity({ voicekitResponse, livekitToken, livekitApiKey, livekitApiSecret } = {}) {
  const responseRoomName = extractRoomNameFromVoiceKitResponse(voicekitResponse);

  let verifiedPayload = null;
  let verificationError = null;
  if (livekitToken && livekitApiKey && livekitApiSecret) {
    try {
      const verified = verifyHs256Jwt(String(livekitToken), {
        secret: String(livekitApiSecret),
        expectedIssuer: String(livekitApiKey),
      });
      verifiedPayload = verified.payload;
    } catch (err) {
      verificationError = err;
    }
  } else if (livekitToken && (!livekitApiKey || !livekitApiSecret)) {
    verificationError = new Error('LiveKit API key/secret not configured for JWT verification');
  }

  const verifiedRoomName = extractRoomNameFromVerifiedPayload(verifiedPayload);

  // Prefer cryptographically verified JWT claim. If VoiceKit response also provides a room name,
  // require consistency when both are present.
  if (verifiedRoomName) {
    if (responseRoomName && responseRoomName !== verifiedRoomName) {
      const err = new Error('VoiceKit response room name does not match verified LiveKit token room claim.');
      err.code = 'LIVEKIT_ROOM_IDENTITY_MISMATCH';
      throw err;
    }
    return {
      roomName: verifiedRoomName,
      roomSid: pickString(verifiedPayload && verifiedPayload.room_sid, verifiedPayload && verifiedPayload.roomSid),
      source: 'verified-livekit-jwt',
      verified: true,
    };
  }

  // Fallback: room name from trusted VoiceKit server response (HTTPS, API-key authenticated).
  // This is a server-side source, not unverified JWT decode.
  if (responseRoomName) {
    return {
      roomName: responseRoomName,
      roomSid: pickString(
        voicekitResponse?.data?.room_sid,
        voicekitResponse?.data?.roomSid,
        voicekitResponse?.room_sid,
        voicekitResponse?.roomSid,
      ),
      source: 'voicekit-response',
      verified: false,
      verificationWarning: verificationError ? verificationError.message : null,
    };
  }

  return {
    roomName: null,
    roomSid: null,
    source: null,
    verified: false,
    unavailableReason: verificationError ? verificationError.message : 'No trusted room identity source available',
  };
}

module.exports = {
  base64UrlDecodeJson,
  verifyHs256Jwt,
  extractRoomNameFromVoiceKitResponse,
  extractRoomNameFromVerifiedPayload,
  resolveTrustedLivekitRoomIdentity,
};
